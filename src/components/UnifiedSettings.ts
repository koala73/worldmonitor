import {
  CANONICAL_FEEDS_META as CANONICAL_FEEDS,
  INTEL_SOURCES_META as INTEL_SOURCES,
  SOURCE_REGION_MAP,
} from '@/config/feeds-meta';
import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { openExternalUrl } from '@/services/external-navigation';
import { THEATER_PRESETS, getTheaterPreset, getTheaterPresetEnableList, resolveTheaterPresetSources, type TheaterPreset } from '@/config/theater-presets';
import {
  PANEL_CATEGORY_MAP,
  ALL_PANELS,
  getEffectivePanelConfig,
  getVariantPanelCategories,
  isPanelEntitled,
  FREE_MAX_PANELS,
  countFreePanelCapUsage,
  isFreePanelCapCounted,
  isPanelInVariantDefaults,
} from '@/config/panels';
import { isProUser } from '@/services/widget-store';
import { SITE_VARIANT } from '@/config/variant';
import { I18N_RESOURCES_LOADED_EVENT, getLocale, t } from '@/services/i18n';
import { copyText, dismissSecretCopyFallback } from '@/utils/copy-text';
import { replaceRawI18nKeyPlaceholders } from '@/utils/i18n-raw-key-healer';
import { createSettingsButton } from '@/components/settings-button';
import { confirmDialog } from '@/components/confirm-dialog';
import {
  getPanelToggleA11yState,
  restoreSettingsToggleFocus,
} from '@/components/unified-settings-interactions';
import {
  buildNav,
  diffNav,
  isPreferenceSection,
  isSettingsSectionId,
  pageEntryEffect,
  reduceNav,
  searchNav,
  searchTerms,
  sectionLabelKey,
  type MountedSection,
  type NavEvent,
  type NavGroup,
  type NavLayout,
  type NavState,
  type PreferenceSectionId,
  type RowSummary,
  type SectionMount,
  type SettingsFacts,
  type SettingsSectionId,
  type ShellSectionId,
} from '@/config/settings-sections';
import { getThemePreference } from '@/utils/theme-manager';
import type { MapProvider } from '@/config/basemap';
import { escapeHtml } from '@/utils/sanitize';
import { safeStorageRemove, safeStorageSet } from '@/utils/safe-storage';
import type { PanelConfig } from '@/types';
import { renderPreferenceSection } from '@/services/preferences-content';
import { mountInstallEntry } from '@/services/pwa-install';
import { renderNotificationsSettings } from '@/services/notifications-settings';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { isClerkAuthEnabled, signOut } from '@/services/clerk';
import { requestOwnAccountDeletion } from '@/services/account-deletion';
import { downloadOwnAccountExport } from '@/services/account-export';
import { track, trackAgentConnect, trackApiAction } from '@/services/analytics';
import {
  getEntitlementState,
  getEntitlementVerificationStatus,
  hasEmbedAccessForAccount,
  hasFeature,
  isEntitled,
  onEntitlementChange,
  onEntitlementVerificationChange,
} from '@/services/entitlements';
import { hasPremiumAccess } from '@/services/panel-gating';
import { getSubscription, hasSubscriptionSnapshotForUser, isSubscriptionLoaded, onSubscriptionChange, openBillingPortal, prereserveBillingPortalTab, type SubscriptionInfo } from '@/services/billing';
import { BusinessSeatsSection } from '@/components/BusinessSeatsSection';
import { EnterpriseSeatsSection } from '@/components/EnterpriseSeatsSection';
import {
  deriveBillingUxState,
  getReactivationHref,
  getSubscriptionStatusTone,
  type BillingStatusTone,
} from '@/services/billing-state';
import { createApiKey, listApiKeys, revokeApiKey, type ApiKeyInfo } from '@/services/api-keys';
import {
  getSelfHostKeySnapshot,
  removeSelfHostKey,
  saveSelfHostKey,
  subscribeSelfHostKey,
  type SelfHostKeySnapshot,
  type SelfHostKeyStatus,
  type SelfHostKeyWriteResult,
} from '@/services/self-host-key';
import { hasDesktopKeyAccess } from '../../shared/desktop-key-access.js';
import { createEmbedKey, listEmbedKeys, parseEmbedAllowedOrigins, revokeEmbedKey, type EmbedKeyInfo } from '@/services/embed-keys';
import { listMcpClients, revokeMcpClient, fetchMcpQuota, type McpClientInfo, type McpQuota } from '@/services/mcp-clients';
import { MCP_AGENT_CLIENTS, MCP_SERVER_URL, type McpAgentClient } from '@/config/mcp-agent-clients';
import {
  acknowledgePlanLimitNotice,
  listCurrentPlanLimitNotices,
  type ApiPlanLimitNotice,
} from '@/services/api-plan-limit-notices';
import { isImeEnter, setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { checkoutConsentHtml, legalLinksHtml, LEGAL_LINK_ATTR } from '@/utils/legal-links';
import { dashboardSiteLinksHtml } from '@/utils/dashboard-site-links';
import { resolveDashboardSiteOrigin } from '@/config/dashboard-reference-links';
import {
  API_STARTER_SWITCH_SOURCE_PLANS,
  API_SWITCH_ENTRY_LABEL,
  API_SWITCH_UNAVAILABLE_BODY,
} from '@/services/api-starter-switch-copy';
import {
  CORPORATE_TEAM_SEATS_LINK_LABEL,
  CORPORATE_TEAM_SEATS_PREFIX,
  CORPORATE_UPGRADE_DESC,
  corporateUpgradeHeading,
  getCorporateUpgradeNudge,
} from '@/services/corporate-domain-nudge';
import { createFocusTrap, type FocusTrap } from '@/utils/focus-trap';
import {
  overlayHistory,
  type OverlayCloseOrigin,
  type OverlayId,
  type OverlayOpenHandle,
} from '@/utils/overlay-history';
import { isMobileDevice } from '@/utils';
import {
  FONT_SCALE_STEPS,
  fontScaleLabel,
  panelFontScaleSummary,
  parseFontScale,
} from '@/services/font-scale-settings';
import { showToast } from '@/utils/toast';
import {
  IN_PLACE_UPGRADE_SOURCE_PLANS,
  PRO_ANNUAL_SWITCH_SOURCE_PLAN,
  UPGRADE_ENTRY_LABEL,
  UPGRADE_UNAVAILABLE_BODY,
  buildSwitchPromoLine,
  switchCopy,
} from '@/services/pro-business-upgrade-copy';
import { activePromo, promoDisplayPrices, type PromoCampaign, type PromoDisplayPrices } from '../../shared/promo-campaign';
import { declareOverlay } from '@/utils/open-modal';
import { closestEventTarget, getEventElement } from '@/utils/event-element';

export interface UnifiedSettingsConfig {
  getPanelSettings: () => Record<string, PanelConfig>;
  savePanelSettings: (panels: Record<string, PanelConfig>) => void;
  getDisabledSources: () => Set<string>;
  toggleSource: (name: string) => void;
  setSourcesEnabled: (names: string[], enabled: boolean) => void;
  getAllSourceNames: () => string[];
  getLocalizedPanelName: (key: string, fallback: string) => string;
  resetLayout: () => void;
  isDesktopApp: boolean;
  onMapProviderChange?: (provider: MapProvider) => void;
  /**
   * The user finished editing Settings → SOURCES and the enabled set is not
   * what it was when the overlay opened.
   *
   * Sources apply to `ctx.disabledSources` on click (no draft/Save step like
   * panels), but nothing subscribed to that write, so the change only reached
   * the dashboard at the next `REFRESH_INTERVALS.feeds` tick
   * (#6380). This is the subscription.
   *
   * Fired on teardown rather than per click on purpose: the overlay covers the
   * dashboard, so nothing is observable until it closes, and a per-click
   * refetch would be a request storm while the user works through the grid
   * (the budget guarded by e2e/dashboard-news-request-budget.spec.ts). Once per
   * settings session, and only when the selection genuinely moved.
   */
  onSourcesChanged?: () => void;
}

/** What the self-host Desktop key section shows (plan 2026-11-04-001, U6). */
/** What the user types to confirm account deletion. Not translated: it is a token, not prose. */
const DELETION_PHRASE = 'DELETE';
/** setTimeout's largest delay; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

const SELF_HOST_KEY_TONE: Record<SelfHostKeyStatus, 'ok' | 'warn' | 'bad' | 'neutral'> = {
  none: 'neutral',
  active: 'ok',
  invalid: 'bad',
  not_desktop_key: 'bad',
  over_cap: 'bad',
  lapsed: 'bad',
  unavailable: 'warn',
  disabled: 'neutral',
};

/**
 * Map the verdict service's snapshot to one displayed state. An active verdict
 * the client no longer trusts (past the 24-hour bound) reads as "could not
 * verify", because that is why Pro is off.
 */
function selfHostKeyDisplay(snapshot: SelfHostKeySnapshot): { state: SelfHostKeyStatus; staleNote: boolean } | null {
  const verdict = snapshot.verdict;
  if (snapshot.selfHosted !== true || !verdict) return null;
  if (!verdict.enabled || verdict.status === 'disabled') return { state: 'disabled', staleNote: false };
  if (verdict.status === 'active') {
    return snapshot.unlock === 'unlocked'
      ? { state: 'active', staleNote: verdict.stale || snapshot.checkFailed }
      : { state: 'unavailable', staleNote: false };
  }
  return { state: verdict.status, staleNote: false };
}
type AccountRequest = { userId: string; generation: number };

/**
 * Plan-card palette per billing status tone (#7315).
 *
 * The tone comes from the shared coverage predicate in billing-state.ts, never
 * from a status string compared here — a cancelled plan still inside its paid
 * window is a paying customer and must not be painted like a dead account.
 *
 * `unknown` (a provider status this client does not model) is deliberately the
 * neutral grey, not red: we are inside the isEntitled() branch, so claiming a
 * problem we have not established would repeat the bug in a new colour.
 *
 * Colours live on `--billing-tone-*` in main.css so [data-theme="light"] can
 * raise every tone to WCAG AA for the 13px-bold plan name. The card only
 * stamps `data-billing-tone`; it must not inline hex, or those overrides
 * never apply. The status sentence stays on theme-aware var(--text-dim).
 */

export class UnifiedSettings {
  private overlay: HTMLElement;
  private focusTrap: FocusTrap;
  private config: UnifiedSettingsConfig;
  /** Where the window is. Written only by dispatch() and rebuild(). */
  private nav: NavState | null = null;
  /** Pages mounted this session. Each mounts on first visit and stays until close. */
  private readonly pages = new Map<SettingsSectionId, { el: HTMLElement; mounted: MountedSection }>();
  /** Where the home list and each page were last scrolled this session. */
  private readonly scrollOffsets = new Map<SettingsSectionId | 'home', number>();
  /** The last page shown while this shell has lived, open or closed. The modal reopens on it. */
  private recentPage: SettingsSectionId | null = null;
  /** The sidebar search text. The sheet has no search, so it is empty there. */
  private navQuery = '';
  /** Embed access the home rows were last built for. Search can hide the row, so the DOM cannot answer this. */
  private renderedEmbedAccess = false;
  private installCleanup: (() => void) | null = null;
  private legalLinkHandoffAttached = false;
  private activeSourceRegion = 'all';
  private sourceFilter = '';
  private activePanelCategory = 'all';
  private panelFilter = '';
  private escapeHandler: (e: KeyboardEvent) => void;
  private draftPanelSettings: Record<string, PanelConfig> = {};
  private panelsJustSaved = false;
  private savedTimeout: ReturnType<typeof setTimeout> | null = null;
  private confirmingClose = false;
  /** Runs once Settings has actually closed; dropped when the user keeps it open. */
  private afterTeardown: (() => void) | null = null;
  private historyRegistered = false;
  /** The open page's history entry on the phone sheet, from request until it closes. */
  private pageEntry: OverlayOpenHandle | null = null;
  /**
   * `sourceSelectionSignature()` as of the last open(), or null while closed.
   *
   * A signature rather than a "something was toggled" flag: a source click can
   * legitimately fail to mutate anything (the free-tier cap toasts and returns
   * without touching the set), and toggling a source off and back on again is a
   * net no-op the dashboard must not be asked to reload for.
   */
  private sourceSelectionBaseline: string | null = null;
  private apiKeys: ApiKeyInfo[] = [];
  private apiKeysLoading = false;
  private apiKeysError = '';
  private newlyCreatedKey: string | null = null;
  /** Bumped when settings closes so a pending copy cannot reveal into the next open. */
  private secretCopySession = 0;
  // ---- Embeds tab (partner-embed `wme_` keys) ----
  private embedKeys: EmbedKeyInfo[] = [];
  private embedKeysLoading = false;
  private embedKeyCreating = false;
  private embedKeysError = '';
  private newlyCreatedEmbedKey: string | null = null;
  private planLimitNotices: ApiPlanLimitNotice[] = [];
  private planLimitNoticesLoading = false;
  private planLimitNoticesError = '';
  // ---- Business Pro seats (plan 2026-07-24-001 U7) ----
  private readonly businessSeatsSection: BusinessSeatsSection;
  private readonly enterpriseSeatsSection: EnterpriseSeatsSection;
  // ---- Connected MCP clients tab (plan 2026-05-10-001 U9) ----
  private mcpClients: McpClientInfo[] = [];
  private mcpClientsLoading = false;
  private mcpClientsError = '';
  private mcpQuota: McpQuota | 'unavailable' | null = null;
  /** setInterval handle for quota auto-refresh; cleared on close()/destroy()/tab-switch. */
  private mcpQuotaTimer: ReturnType<typeof setInterval> | null = null;
  private accountUserId: string | null = getAuthState().user?.id ?? null;
  private accountDataGeneration = 0;
  private accountEntitlementRefreshPending = false;
  private unsubscribeAuth: (() => void) | null = null;
  private unsubscribeSelfHostKey: (() => void) | null = null;
  private selfHostKeyBusy: 'save' | 'remove' | null = null;
  private selfHostKeyRenderedHtml: string | null = null;
  private selfHostKeyMessage = '';
  private selfHostKeyRejected = false;
  private unsubscribeEntitlement: (() => void) | null = null;
  private unsubscribeEntitlementVerification: (() => void) | null = null;
  private unsubscribeSubscription: (() => void) | null = null;
  private deletionDialog: HTMLElement | null = null;
  private deletionFocusTrap: FocusTrap | null = null;
  private deletionBusy = false;
  private accountDataBusy = false;
  private deletionError = '';
  private deletionPhraseHandler: (() => void) | null = null;

  constructor(config: UnifiedSettingsConfig) {
    this.config = config;

    this.overlay = document.createElement('div');
    this.overlay.className = 'modal-overlay';
    this.overlay.id = 'unifiedSettingsModal';
    this.overlay.setAttribute('role', 'dialog');
    this.overlay.setAttribute('aria-modal', 'true');
    declareOverlay(this.overlay, { reload: 'blocking' });
    this.overlay.setAttribute('aria-label', t('header.settings'));
    this.focusTrap = createFocusTrap(this.overlay);
    this.businessSeatsSection = new BusinessSeatsSection(this.overlay);
    this.enterpriseSeatsSection = new EnterpriseSeatsSection(this.overlay);

    this.resetPanelDraft();

    this.escapeHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (this.deletionDialog) {
          e.stopPropagation();
          if (!this.deletionBusy) this.closeDeletionDialog();
          return;
        }
        this.close();
      }
    };

    this.overlay.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;

      if (this.deletionDialog) return;

      if (target === this.overlay) {
        this.close();
        return;
      }

      if (target.closest('.unified-settings-close')) {
        this.close();
        return;
      }

      if (target.closest('.upgrade-pro-cta')) {
        this.handleUpgradeClick();
        return;
      }

      if (target.closest('.retry-plan-status-btn')) {
        window.location.reload();
        return;
      }

      if (target.closest('.upgrade-to-pro-business-btn')) {
        const planKey = getSubscription()?.planKey;
        import('@/services/checkout')
          .then((m) => m.startProBusinessUpgrade(
            planKey,
            () => showToast(UPGRADE_UNAVAILABLE_BODY),
            () => this.focusUpgradeToProBusinessButton(),
          ))
          .catch(() => showToast(UPGRADE_UNAVAILABLE_BODY));
        return;
      }

      if (this.config.isDesktopApp && target.closest('.upgrade-corporate-team-link')) {
        e.preventDefault();
        void openExternalUrl(`${WEB_APP_ORIGIN}/pro#pricing`);
        return;
      }

      if (target.closest('.switch-to-api-starter-btn')) {
        import('@/services/checkout')
          .then((m) => m.startApiStarterSwitch(() => this.focusSwitchToApiStarterButton()))
          .then((outcome) => {
            if (outcome === 'not-switchable') showToast(API_SWITCH_UNAVAILABLE_BODY);
          })
          .catch(() => showToast(API_SWITCH_UNAVAILABLE_BODY));
        return;
      }

      if (target.closest('.upgrade-to-business-btn')) {
        // Self-serve Starter→Business upgrade (#4634): open the Dodo customer
        // portal, which surfaces the prorated plan change via the product
        // collection ("Allow Subscription Updates" enabled). Same hosted open
        // path as Manage Billing — Dodo owns payment + 3DS + proration; a failed
        // charge (prevent_change) leaves the customer on Starter.
        const reservedWin = prereserveBillingPortalTab();
        void openBillingPortal(reservedWin).then((result) => {
          // The portal session exists but no window opened (native handoff
          // refused and the browser fallback was blocked). Saying nothing here
          // reads as a dead click on a paid feature.
          if (result.outcome === 'open-failed') {
            showToast(t('settings.account.portal.openFailed'));
            return;
          }
          if (result.outcome === 'no-customer') {
            showToast(t('settings.account.portal.unavailable'));
          }
        });
        return;
      }

      if (target.closest('.switch-to-yearly-btn')) {
        const planKey = getSubscription()?.planKey;
        import('@/services/checkout')
          .then((m) => m.startProAnnualSwitch(
            planKey,
            () => showToast(switchCopy(t).unavailableBody),
            () => this.focusSwitchToYearlyButton(),
          ))
          .catch(() => showToast(switchCopy(t).unavailableBody));
        return;
      }

      if (target.closest('[data-download-account-data]')) {
        void this.downloadAccountData();
        return;
      }

      if (target.closest('[data-delete-account]')) {
        this.openDeletionDialog();
        return;
      }

      if (target.closest('.manage-billing-btn')) {
        // Pre-reserve the portal tab synchronously inside the click
        // handler so the popup blocker doesn't suppress the eventual
        // window.open inside openBillingPortal (which runs after an
        // await of the Convex action).
        const reservedWin = prereserveBillingPortalTab();
        void openBillingPortal(reservedWin).then((result) => {
          // NO_CUSTOMER: user is entitled but has no Dodo customer row
          // (comp grant, restore race, or post-purge cancellation). Send
          // them somewhere actionable instead of leaving them in a
          // generic Dodo portal that won't recognise them.
          // The portal session exists but no window opened (native handoff
          // refused and the browser fallback was blocked). Saying nothing here
          // reads as a dead click on a paid feature.
          if (result.outcome === 'open-failed') {
            showToast(t('settings.account.portal.openFailed'));
            return;
          }
          if (result.outcome === 'no-customer') {
            showToast(t('settings.account.portal.unavailable'));
          }
        });
        return;
      }

      const planNoticeAck = target.closest<HTMLElement>('[data-plan-limit-ack]');
      if (planNoticeAck?.dataset.planLimitAck) {
        void this.handleAcknowledgePlanLimitNotice(planNoticeAck.dataset.planLimitAck);
        return;
      }

      const planNoticeCta = target.closest<HTMLElement>('[data-plan-limit-cta]');
      if (planNoticeCta?.dataset.planLimitCta) {
        this.handlePlanLimitNoticeCta(planNoticeCta.dataset.planLimitCta);
        return;
      }

      const section = target.closest<HTMLElement>('[data-settings-nav]')?.dataset.settingsNav;
      if (isSettingsSectionId(section)) {
        this.dispatch({ type: 'select', id: section });
        return;
      }

      if (target.closest('[data-settings-back]')) {
        this.dispatch({ type: 'back' });
        return;
      }

      const signOutButton = target.closest<HTMLButtonElement>('[data-settings-signout]');
      if (signOutButton) {
        // The auth subscription rebuilds Settings for the signed-out state.
        signOutButton.disabled = true;
        signOut().catch(() => {
          signOutButton.disabled = false;
          showToast(t('settings.signOutFailed'));
        });
        return;
      }

      if (target.closest('[data-settings-signin]')) {
        this.afterTeardown = () => { import('@/services/clerk').then(m => m.openSignIn()).catch(() => {}); };
        this.close();
        return;
      }

      const panelCatPill = target.closest<HTMLElement>('[data-panel-cat]');
      if (panelCatPill?.dataset.panelCat) {
        this.activePanelCategory = panelCatPill.dataset.panelCat;
        this.panelFilter = '';
        const searchInput = this.overlay.querySelector<HTMLInputElement>('.panels-search input');
        if (searchInput) searchInput.value = '';
        this.renderPanelCategoryPills();
        this.renderPanelsTab();
        return;
      }

      if (target.closest('.panels-reset-layout')) {
        this.config.resetLayout();
        return;
      }

      if (target.closest('.panels-save-layout')) {
        this.savePanelChanges();
        this.refreshSummaries();
        return;
      }

      const panelItem = target.closest<HTMLElement>('.panel-toggle-item');
      if (panelItem?.dataset.panel) {
        if (panelItem.dataset.proLocked) {
          // Absolute + routed: a relative /pro resolves against tauri://localhost
          // in the desktop WebView, where no such route is served (#5911).
          void openExternalUrl(`${WEB_APP_ORIGIN}/pro`);
          return;
        }
        const panelKey = panelItem.dataset.panel;
        const shouldRestoreFocus = document.activeElement === panelItem;
        this.toggleDraftPanel(panelKey);
        this.refreshSummaries();
        restoreSettingsToggleFocus(
          shouldRestoreFocus,
          this.overlay.querySelectorAll<HTMLElement>('.panel-toggle-item'),
          'panel',
          panelKey,
        );
        return;
      }

      const sourceItem = target.closest<HTMLElement>('.source-toggle-item');
      if (sourceItem?.dataset.source) {
        const sourceName = sourceItem.dataset.source;
        const shouldRestoreFocus = document.activeElement === sourceItem;
        this.config.toggleSource(sourceName);
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        this.refreshSummaries();
        restoreSettingsToggleFocus(
          shouldRestoreFocus,
          this.overlay.querySelectorAll<HTMLElement>('.source-toggle-item'),
          'source',
          sourceName,
        );
        return;
      }

      const pill = target.closest<HTMLElement>('.unified-settings-region-pill');
      if (pill?.dataset.region) {
        this.activeSourceRegion = pill.dataset.region;
        this.sourceFilter = '';
        const searchInput = this.overlay.querySelector<HTMLInputElement>('.sources-search input');
        if (searchInput) searchInput.value = '';
        this.renderRegionPills();
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        return;
      }

      if (target.closest('.sources-select-all')) {
        const visible = this.getVisibleSourceNames();
        this.config.setSourcesEnabled(visible, true);
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        this.refreshSummaries();
        return;
      }

      const presetChip = target.closest<HTMLElement>('.unified-settings-preset-chip');
      if (presetChip?.dataset.presetId) {
        this.applyCoveragePreset(presetChip.dataset.presetId);
        return;
      }

      if (target.closest('.sources-select-none')) {
        const visible = this.getVisibleSourceNames();
        this.config.setSourcesEnabled(visible, false);
        this.renderSourcesGrid();
        this.updateSourcesCounter();
        this.refreshSummaries();
        return;
      }

      if (target.closest('.api-keys-create-btn')) {
        void this.handleCreateApiKey();
        return;
      }

      const revokeBtn = target.closest<HTMLElement>('.api-keys-revoke-btn');
      if (revokeBtn?.dataset.keyId) {
        void this.handleRevokeApiKey(revokeBtn.dataset.keyId);
        return;
      }

      if (target.closest('.api-keys-copy-btn')) {
        const key = this.newlyCreatedKey;
        if (key) {
          this.copyOwnedSecret(
            key,
            () => this.overlay.isConnected && this.overlay.classList.contains('active') && this.newlyCreatedKey === key,
            '.api-keys-copy-btn',
          );
        }
        return;
      }

      if (target.closest('.embed-keys-create-btn')) {
        void this.handleCreateEmbedKey();
        return;
      }

      const embedRevokeBtn = target.closest<HTMLElement>('.embed-keys-revoke-btn');
      if (embedRevokeBtn?.dataset.keyId) {
        void this.handleRevokeEmbedKey(embedRevokeBtn.dataset.keyId);
        return;
      }

      if (target.closest('.embed-keys-copy-btn')) {
        const key = this.newlyCreatedEmbedKey;
        if (key) {
          this.copyOwnedSecret(
            key,
            () => this.overlay.isConnected && this.overlay.classList.contains('active') && this.newlyCreatedEmbedKey === key,
            '.embed-keys-copy-btn',
          );
        }
        return;
      }

      const mcpRevokeBtn = target.closest<HTMLElement>('.mcp-clients-revoke-btn');
      if (mcpRevokeBtn?.dataset.tokenId) {
        void this.handleRevokeMcpClient(mcpRevokeBtn.dataset.tokenId);
        return;
      }

      const businessInviteBtn = target.closest<HTMLElement>('.business-seats-invite-btn');
      if (businessInviteBtn) {
        void this.businessSeatsSection.handleInvite();
        return;
      }

      const businessRemoveBtn = target.closest<HTMLElement>('.business-seat-remove-btn');
      if (businessRemoveBtn?.dataset.grantId) {
        void this.businessSeatsSection.handleRemove(businessRemoveBtn.dataset.grantId);
        return;
      }

      const enterpriseInviteBtn = target.closest<HTMLElement>('.enterprise-seats-invite-btn');
      if (enterpriseInviteBtn) {
        void this.enterpriseSeatsSection.handleInvite();
        return;
      }

      const enterpriseRemoveBtn = target.closest<HTMLElement>('.enterprise-seat-remove-btn');
      if (enterpriseRemoveBtn?.dataset.memberId) {
        void this.enterpriseSeatsSection.handleRemove(enterpriseRemoveBtn.dataset.memberId);
        return;
      }

      if (target.closest('.enterprise-ema-toggle-btn')) {
        void this.enterpriseSeatsSection.handleEmaToggle();
        return;
      }
      if (target.closest('.enterprise-ema-add-btn')) {
        void this.enterpriseSeatsSection.handleEmaAdd();
        return;
      }
      if (target.closest('.enterprise-ema-copy-btn')) {
        void this.enterpriseSeatsSection.handleEmaCopyTenant();
        return;
      }
      const emaRemoveBtn = target.closest<HTMLElement>('.enterprise-ema-remove-btn');
      if (emaRemoveBtn?.dataset.issuer) {
        void this.enterpriseSeatsSection.handleEmaRemove(emaRemoveBtn.dataset.issuer);
        return;
      }

      const agentControl = target.closest<HTMLElement>('[data-agent-connect]');
      // Resolve against the catalog so only closed ids reach analytics.
      const agentClient = MCP_AGENT_CLIENTS.find((c) => c.id === agentControl?.dataset.agentConnect);
      if (agentControl && agentClient) {
        trackAgentConnect(agentClient.id, agentControl.tagName === 'A' ? 'link' : 'copy');
      }

      const mcpCopyBtn = target.closest<HTMLElement>('.mcp-copy-btn');
      if (mcpCopyBtn?.dataset.copyValue) {
        const value = mcpCopyBtn.dataset.copyValue;
        const label = mcpCopyBtn.dataset.copyLabel ?? 'Copy';
        const flash = (text: string) => {
          mcpCopyBtn.textContent = text;
          setTimeout(() => { mcpCopyBtn.textContent = label; }, 1500);
        };
        void copyText(value).then((copied) => {
          flash(copied ? 'Copied!' : 'Copy failed');
        });
        return;
      }
    });

    this.overlay.addEventListener('change', (e) => {
      const select = closestEventTarget<HTMLSelectElement>(e.target, '[data-panel-font-scale]');
      const panelKey = select?.dataset.panelFontScale;
      if (!select || !panelKey) return;
      const panel = this.draftPanelSettings[panelKey];
      if (!panel) return;

      if (select.value === 'global') {
        delete panel.fontScale;
      } else {
        const scale = parseFontScale(select.value);
        if (scale === undefined) {
          select.value = panel.fontScale === undefined ? 'global' : String(panel.fontScale);
          return;
        }
        panel.fontScale = scale;
      }

      const row = select.closest('.panel-settings-item');
      const scaleSummary = row?.querySelector('[data-panel-scale-summary]');
      if (scaleSummary) scaleSummary.textContent = panelFontScaleSummary(panel.fontScale);
      this.panelsJustSaved = false;
      row
        ?.querySelector('.panel-toggle-item')
        ?.classList.toggle(
          'changed',
          this.isPanelDraftChanged(panelKey, panel, this.config.getPanelSettings()),
        );
      this.updatePanelsFooter();
    });

    this.overlay.addEventListener('input', (e) => {
      const target = getEventElement(e.target);
      if (!(target instanceof HTMLInputElement)) return;
      if (target.matches('[data-settings-search]')) {
        this.navQuery = target.value;
        this.renderHome();
      } else if (target.closest('.panels-search')) {
        this.panelFilter = target.value;
        this.renderPanelsTab();
      } else if (target.closest('.sources-search')) {
        this.sourceFilter = target.value;
        this.renderSourcesGrid();
        this.updateSourcesCounter();
      } else if (target.matches('.enterprise-ema-issuer-input')) {
        this.enterpriseSeatsSection.setEmaDraft(target.value);
      }
    });

    // Kept as the reader scrolls: by the time a breakpoint crossing reaches
    // onResize, the old layout's scroller has already lost its offset.
    this.overlay.addEventListener('scroll', (e) => {
      if (this.nav && e.target === this.scroller(this.nav)) {
        this.scrollOffsets.set(this.nav.page ?? 'home', this.scroller(this.nav).scrollTop);
      }
    }, { capture: true, passive: true });

    // Escape in a non-empty sidebar search clears it; the next Escape reaches
    // escapeHandler on the document and closes Settings.
    this.overlay.addEventListener('keydown', (e) => {
      const target = e.target as HTMLInputElement;
      if (e.key !== 'Escape' || !target.matches('[data-settings-search]') || target.value === '') return;
      e.stopPropagation();
      this.clearSearch();
    });

    this.renderFrame();
    document.body.appendChild(this.overlay);
    this.unsubscribeAuth = subscribeAuthState((state) => {
      this.handleAccountIdentityChange(state.user?.id ?? null);
      this.replaceUpgradeSection({ skipIfUnchanged: true });
    });
    // The verdict can land after Settings is built (the first read is never
    // awaited), and it changes on refresh or a premium denial.
    this.unsubscribeSelfHostKey = subscribeSelfHostKey(() => this.refreshSelfHostKeySection());
  }

  private copyOwnedSecret(secret: string, stillHeld: () => boolean, buttonSelector: string): void {
    const session = this.secretCopySession;
    const held = () => stillHeld() && this.secretCopySession === session;
    void copyText(secret, { secret: true, owner: 'settings', retain: held }).then((copied) => {
      if (!held() || !copied) return;
      const btn = this.overlay.querySelector<HTMLElement>(buttonSelector);
      if (btn) {
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
      }
    });
  }

  private handleAccountIdentityChange(nextUserId: string | null): void {
    if (nextUserId === this.accountUserId) return;

    this.secretCopySession += 1;
    dismissSecretCopyFallback();
    this.closeDeletionDialog();
    this.accountUserId = nextUserId;
    this.accountDataGeneration += 1;
    this.accountEntitlementRefreshPending = true;
    this.apiKeys = [];
    this.apiKeysLoading = false;
    this.apiKeysError = '';
    this.newlyCreatedKey = null;
    this.embedKeys = [];
    this.embedKeysLoading = false;
    this.embedKeyCreating = false;
    this.embedKeysError = '';
    this.newlyCreatedEmbedKey = null;
    this.planLimitNotices = [];
    this.planLimitNoticesLoading = false;
    this.planLimitNoticesError = '';
    this.mcpClients = [];
    this.mcpClientsLoading = false;
    this.mcpClientsError = '';
    this.mcpQuota = null;
    this.stopMcpQuotaPolling();
    this.businessSeatsSection.resetForAccountChange();
    this.enterpriseSeatsSection.resetForAccountChange();

    // Replace any rendered A-owned plaintext/list data synchronously. Account
    // loaders stay suppressed until the new entitlement snapshot rerenders.
    if (this.overlay.classList.contains('active')) {
      this.rebuild(false);
    }
  }

  private captureAccountRequest(): AccountRequest | null {
    const userId = getAuthState().user?.id ?? null;
    if (!userId || userId !== this.accountUserId) return null;
    return { userId, generation: this.accountDataGeneration };
  }

  private isAccountRequestCurrent(request: AccountRequest): boolean {
    return request.generation === this.accountDataGeneration
      && request.userId === this.accountUserId
      && request.userId === getAuthState().user?.id;
  }

  public open(section?: SettingsSectionId, replaceOverlayId?: OverlayId): void {
    const reentrant = this.overlay.classList.contains('active');
    this.resetPanelDraft();
    // Only on a FRESH session. open() is re-entrant on an overlay that is
    // already up (the deep-dive "Notify me about this country" jump to the
    // notifications page, an overlayHistory replace), and re-snapshotting there
    // would adopt a source change already made in this session as the baseline
    // — silently discarding the very reload this exists to trigger.
    if (this.sourceSelectionBaseline === null) {
      this.sourceSelectionBaseline = this.sourceSelectionSignature();
    }
    if (reentrant) {
      this.renderPanelsTab();
    } else {
      this.startSession();
    }
    this.overlay.classList.add('active');
    this.focusTrap.activate();
    if (isMobileDevice()) {
      this.historyRegistered = true;
      const close = (origin: OverlayCloseOrigin) => this.close(origin);
      if (replaceOverlayId) overlayHistory.replace(replaceOverlayId, 'settings', close);
      else overlayHistory.open('settings', close);
    }
    // After the Settings entry: a page opened directly stacks its entry above
    // it, so Back from that page lands on the home list.
    this.dispatch({ type: 'open', target: section, layout: isMobileDevice() ? 'sheet' : 'modal', recent: this.recentPage });
    safeStorageSet('wm-settings-open', '1');
    document.addEventListener('keydown', this.escapeHandler);
    window.addEventListener('resize', this.onResize);
    window.addEventListener(I18N_RESOURCES_LOADED_EVENT, this.onTranslationsLoaded);
    track('settings-open', { tab: section ?? 'default' });

    // Rebuild account-scoped pages when entitlements arrive (cold-load race:
    // hasFeature('apiAccess') returns false until the Convex subscription
    // delivers data, so a paid API Starter user sees the upgrade CTA briefly).
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = onEntitlementChange((state) => {
      if (this.accountEntitlementRefreshPending) {
        // Entitlements are account-scoped. Rebuild every account surface so a
        // direct A→B handoff removes/adds MCP and API pages using B's snapshot.
        // Keep the marker through the reset(null) emission; the first real B
        // snapshot must rebuild once more before ordinary targeted refreshes.
        if (state !== null) this.accountEntitlementRefreshPending = false;
        this.rebuild(true);
        return;
      }

      const mcpPageStale = this.pages.has('mcp-clients')
        && (this.overlay.querySelector('[data-mcp-manage]') !== null) !== this.canManageMcpClients();
      const embedsRowStale = this.renderedEmbedAccess !== hasEmbedAccessForAccount(getAuthState().user?.role);
      if (mcpPageStale || embedsRowStale) {
        // Entitlements can legitimately progress from a free/default snapshot
        // to Pro after the account handoff's first non-null emission. Rebuild
        // whenever MCP client management or embed capability changes in
        // either direction.
        this.rebuild(true);
        return;
      }

      const keysHost = this.overlay.querySelector<HTMLElement>('[data-api-keys-host]');
      if (keysHost) {
        setTrustedHtml(keysHost, trustedHtml(this.renderApiKeysContent(), "legacy direct innerHTML migration"));
        this.attachApiKeysHandlers();
        if (this.nav?.page === 'api-keys' && this.canManageKeys()) {
          void this.loadApiKeys();
        }
      }
      const embedsBody = this.pageBody('embeds');
      if (embedsBody) {
        setTrustedHtml(embedsBody, trustedHtml(this.renderEmbedKeysContent(), "legacy direct innerHTML migration"));
        this.attachEmbedKeysHandlers();
        if (this.nav?.page === 'embeds' && getAuthState().user && hasEmbedAccessForAccount(getAuthState().user?.role)) {
          void this.loadEmbedKeys();
        }
      }
      this.replaceUpgradeSection();
      if (this.pages.has('account')) this.loadEnterpriseSeats();
      this.refreshSummaries();
    });
    this.unsubscribeEntitlementVerification?.();
    this.unsubscribeEntitlementVerification = onEntitlementVerificationChange(() => {
      this.replaceUpgradeSection();
    });
    this.unsubscribeSubscription?.();
    this.unsubscribeSubscription = onSubscriptionChange(() => {
      this.replaceUpgradeSection();
      this.refreshApiStarterPrice();
      this.refreshSummaries();
      // Ask for seats whenever the account has ANY subscription row, and let
      // the server decide who owns seats. Filtering here on the display row's
      // plan/status would miss an owner whose Business row is outranked by
      // another subscription (see BusinessSeatsSection.businessSubscriptionId);
      // free accounts have no row at all, so they still never query.
      if (this.pages.has('account') && getSubscription() !== null) {
        void this.businessSeatsSection.load();
      }
    });
  }

  /** Account page entry: seats load only once someone opens the page. */
  private loadAccountSeats(): void {
    if (getSubscription() !== null) {
      void this.businessSeatsSection.load();
    }
    this.loadEnterpriseSeats();
  }

  /**
   * Ask the server for the signed-in user's Enterprise seat view; it returns
   * null for anyone who is not a member. Not gated on the current plan: after
   * a contract ends its members lose the Enterprise plan but keep their seats,
   * and the admin still needs the roster to remove people.
   */
  private loadEnterpriseSeats(): void {
    if (getAuthState().user) {
      void this.enterpriseSeatsSection.load();
    }
  }

  /**
   * Swap the .upgrade-pro-section wrapper in place. Click handlers are
   * delegated at overlay level, so replacing the node needs no rebind.
   */
  private replaceUpgradeSection(opts?: { skipIfUnchanged?: boolean }): void {
    const upgradeSection = this.overlay.querySelector('.upgrade-pro-section');
    if (!upgradeSection) return;
    const fresh = document.createElement('template');
    setTrustedHtml(fresh, trustedHtml(this.renderUpgradeSection().trim(), "legacy direct innerHTML migration"));
    const next = fresh.content.firstElementChild;
    if (!next) return;
    if (opts?.skipIfUnchanged && next.isEqualNode(upgradeSection)) return;

    const activeEl = document.activeElement;
    let restoreSelector: string | null = null;
    if (activeEl instanceof HTMLElement && upgradeSection.contains(activeEl)) {
      const escapeIdent = (s: string) =>
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(s)
          : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
      const classes = [...activeEl.classList].filter((c) => c.length > 0);
      if (classes.length > 0) {
        restoreSelector = `${activeEl.tagName.toLowerCase()}.${classes.map(escapeIdent).join('.')}`;
      }
    }

    upgradeSection.replaceWith(next);
    if (restoreSelector) {
      const restored = next.querySelector<HTMLElement>(restoreSelector);
      if (restored?.isConnected) restored.focus();
    }
  }

  public close(origin: OverlayCloseOrigin = 'control'): void {
    if (origin === 'history') this.historyRegistered = false;
    // An in-flight deletion owns the overlay until it settles. The overlay
    // click handler and escapeHandler already refuse while deletionBusy is
    // set; without this guard the mobile back gesture reaches teardownSettings
    // -> closeDeletionDialog, which clears the latch mid-await and re-permits
    // a second confirmAccountDeletion against the same account. Re-arm the
    // history entry the gesture just consumed, matching the unsaved-changes
    // branch below, so a later back press still closes the overlay. This sits
    // after the flag is cleared above, because that is what makes the
    // re-registration condition reachable.
    if (this.deletionBusy) {
      this.afterTeardown = null;
      if (origin === 'history' && !this.historyRegistered) {
        this.historyRegistered = true;
        overlayHistory.open('settings', (nextOrigin) => this.close(nextOrigin));
      }
      return;
    }
    // Unsaved panel changes → confirm before tearing down. The confirm is a
    // non-blocking in-app dialog (#4559): close() stays synchronous (8 callers)
    // and defers teardown to the user's choice instead of a blocking confirm().
    if (origin !== 'replacement' && this.hasPendingPanelChanges()) {
      if (origin === 'history' && !this.historyRegistered) {
        this.historyRegistered = true;
        overlayHistory.open('settings', (nextOrigin) => this.close(nextOrigin));
      }
      if (this.confirmingClose) return; // a confirm is already on screen
      this.confirmingClose = true;
      void confirmDialog({ message: t('header.unsavedChanges') }).then((discard) => {
        this.confirmingClose = false;
        if (discard) this.teardownSettings('control');
        else this.afterTeardown = null;
      });
      return;
    }
    this.teardownSettings(origin);
  }

  public hasPendingChanges(): boolean {
    return this.hasPendingPanelChanges();
  }

  private teardownSettings(origin: OverlayCloseOrigin = 'control'): void {
    this.secretCopySession += 1;
    dismissSecretCopyFallback();
    this.releasePageEntry();
    if (origin === 'control' && this.historyRegistered) {
      overlayHistory.close('settings');
    }
    this.historyRegistered = false;
    this.overlay.classList.remove('active');
    this.focusTrap.deactivate();
    this.endSession();
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = null;
    this.unsubscribeEntitlementVerification?.();
    this.unsubscribeEntitlementVerification = null;
    this.unsubscribeSubscription?.();
    this.unsubscribeSubscription = null;
    this.clearSwitchPromoExpiry();
    this.stopMcpQuotaPolling();
    this.closeDeletionDialog();
    this.resetPanelDraft();
    safeStorageRemove('wm-settings-open');
    document.removeEventListener('keydown', this.escapeHandler);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener(I18N_RESOURCES_LOADED_EVENT, this.onTranslationsLoaded);
    // Last: the host reloads data in response, and the overlay covering the
    // dashboard has to be gone before that lands for the user to see it.
    this.notifySourceSelectionChanged();
    const afterTeardown = this.afterTeardown;
    this.afterTeardown = null;
    afterTeardown?.();
  }

  /**
   * Order-independent fingerprint of the currently DISABLED source names.
   *
   * NUL is the separator because source names contain spaces ("BBC World"):
   * any separator a name can itself hold collapses `["A B"]` and `["A", "B"]`
   * into one string, which is a silent miss for exactly the swap-one-source-
   * for-another case this comparison exists to catch.
   */
  private sourceSelectionSignature(): string {
    return [...this.config.getDisabledSources()].sort().join('\u0000');
  }

  /**
   * Tell the host the source selection moved during this settings session.
   *
   * Every close path funnels through teardownSettings — the close button, Esc,
   * the overlay backdrop, mobile history back, and the discard branch of the
   * unsaved-panel-changes confirm — so this is the single chokepoint. `destroy()`
   * deliberately does not reach it: the dashboard is going away.
   */
  private notifySourceSelectionChanged(): void {
    const baseline = this.sourceSelectionBaseline;
    this.sourceSelectionBaseline = null;
    // null baseline = never opened. A teardown without an open has no session
    // to compare against, and firing there would reload on a spurious close.
    if (baseline === null || baseline === this.sourceSelectionSignature()) return;
    this.config.onSourcesChanged?.();
  }

  public refreshSourceToggles(): void {
    const active = document.activeElement;
    const focusedSource = active instanceof HTMLElement
      && this.overlay.contains(active) && active.classList.contains('source-toggle-item')
      ? active.dataset.source : undefined;
    this.renderSourcesGrid();
    this.updateSourcesCounter();
    this.refreshSummaries();
    if (focusedSource !== undefined) {
      restoreSettingsToggleFocus(
        true,
        this.overlay.querySelectorAll<HTMLElement>('.source-toggle-item'),
        'source',
        focusedSource,
      );
    }
  }

  public refreshPanelToggles(): void {
    this.resetPanelDraft();
    this.renderPanelsTab();
    this.refreshSummaries();
  }

  public getButton(): HTMLButtonElement {
    return createSettingsButton(() => this.open());
  }

  public destroy(): void {
    this.secretCopySession += 1;
    dismissSecretCopyFallback();
    this.releasePageEntry();
    if (this.historyRegistered) overlayHistory.close('settings');
    this.historyRegistered = false;
    if (this.savedTimeout) clearTimeout(this.savedTimeout);
    this.clearSwitchPromoExpiry();
    this.endSession();
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = null;
    this.unsubscribeEntitlementVerification?.();
    this.unsubscribeEntitlementVerification = null;
    this.unsubscribeSubscription?.();
    this.unsubscribeSubscription = null;
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = null;
    this.unsubscribeSelfHostKey?.();
    this.unsubscribeSelfHostKey = null;
    this.stopMcpQuotaPolling();
    this.closeDeletionDialog();
    document.removeEventListener('keydown', this.escapeHandler);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener(I18N_RESOURCES_LOADED_EVENT, this.onTranslationsLoaded);
    // Teardown, not a user-initiated close: release the trap's document
    // listener without handing focus back to a trigger that is also going away.
    this.focusTrap.deactivate({ restoreFocus: false });
    this.overlay.remove();
  }

  // ---------------------------------------------------------------------------
  // Shell: home list, drill-in pages and the one navigation writer
  // ---------------------------------------------------------------------------

  /** Builds the persistent frame once. Pages and home rows fill it per session. */
  private renderFrame(): void {
    setTrustedHtml(this.overlay, trustedHtml(`
      <div class="modal unified-settings-modal" data-settings-depth="home">
        <div class="modal-header">
          <button type="button" class="us-back" data-settings-back hidden aria-label="${escapeHtml(t('settings.back'))}"><span aria-hidden="true">‹</span> ${escapeHtml(t('header.tabSettings'))}</button>
          <span class="modal-title" data-settings-title>${escapeHtml(t('header.settings'))}</span>
          <button class="modal-close unified-settings-close" aria-label="Close">×</button>
        </div>
        <nav class="us-home" data-settings-home aria-label="${escapeHtml(t('header.tabSettings'))}">
          <div class="us-search">
            <input type="search" class="us-search-input" data-settings-search autocomplete="off" spellcheck="false"
              placeholder="${escapeHtml(t('modals.settingsWindow.shellSearchPlaceholder'))}" aria-label="${escapeHtml(t('modals.settingsWindow.shellSearchPlaceholder'))}" aria-controls="us-home-rows">
          </div>
          ${this.config.isDesktopApp ? '' : '<div class="us-install-slot" data-pwa-install-entry></div>'}
          <div class="us-home-rows" id="us-home-rows" data-settings-rows></div>
          <p class="us-search-empty" data-settings-empty aria-live="polite"></p>
        </nav>
        <div class="us-pages" data-settings-pages></div>
      </div>
    `, 'settings frame; static markup and escaped translations'));
  }

  private startSession(): void {
    this.endSession();
    this.scrollOffsets.clear();
    this.clearSearch();
    this.attachLegalLinkHandoff();
    const installHost = this.overlay.querySelector<HTMLElement>('[data-pwa-install-entry]');
    if (installHost) this.installCleanup = mountInstallEntry(installHost);
  }

  /** Disposes every mounted page and returns to no navigation state. */
  private endSession(): void {
    this.disposePages();
    this.nav = null;
    this.installCleanup?.();
    this.installCleanup = null;
    this.reflectNav();
  }

  private readFacts(): SettingsFacts {
    const user = getAuthState().user;
    return {
      signedIn: user !== null,
      canSignIn: isClerkAuthEnabled(),
      isDesktopApp: this.config.isDesktopApp,
      embedAccess: hasEmbedAccessForAccount(user?.role),
      account: user ? { plan: this.accountPlanLabel(), email: user.email } : null,
      panels: this.panelCounts(),
      sourcesOn: (() => {
        const disabled = this.config.getDisabledSources();
        return this.config.getAllSourceNames().filter((name) => !disabled.has(name)).length;
      })(),
      theme: getThemePreference(),
    };
  }

  /** The panels that read as on in the Panels page, out of every panel it lists. */
  private panelCounts(): { on: number; total: number } {
    const pro = isProUser();
    const entries = this.listedPanelEntries();
    const on = entries.filter(([key, panel]) => {
      const resolvedPanel = ALL_PANELS[key] ? getEffectivePanelConfig(key, SITE_VARIANT) : panel;
      return panel.enabled && isPanelEntitled(key, resolvedPanel, pro);
    }).length;
    return { on, total: entries.length };
  }

  /** Short plan name for the account card. Empty while the plan is still resolving. */
  private accountPlanLabel(): string {
    if (!isEntitled() && hasPremiumAccess()) return t('settings.account.planPremium');
    if (isEntitled()) return getSubscription()?.displayName ?? 'Pro';
    return getEntitlementState() === null ? '' : t('settings.account.planFree');
  }

  private formatSummary(summary: RowSummary): string {
    switch (summary.kind) {
      case 'count':
        return t('settings.summary.count', { on: String(summary.on), total: String(summary.total) });
      case 'total':
        return new Intl.NumberFormat(getLocale()).format(summary.count);
      case 'text':
        return t(summary.key);
      case 'account':
        return [summary.plan, summary.email].filter(Boolean).join(' · ');
    }
  }

  /** Renders the home rows, or on the modal the sidebar rows that match its search. */
  private renderHome(): void {
    const rows = this.overlay.querySelector<HTMLElement>('[data-settings-rows]');
    if (!rows) return;
    const facts = this.readFacts();
    this.renderedEmbedAccess = facts.embedAccess;
    const { groups, hits } = searchNav(buildNav(facts), this.navQuery, searchTerms(t));
    setTrustedHtml(rows, trustedHtml(
      groups.map((group) => this.renderNavGroup(group)).join(''),
      'settings home rows; every interpolated value escaped',
    ));
    const empty = this.overlay.querySelector<HTMLElement>('[data-settings-empty]');
    if (empty) empty.textContent = this.navQuery.trim() !== '' && hits === 0 ? t('settings.search.empty') : '';
    this.markCurrentRow();
  }

  /** The modal's sidebar marks the open page's row; the sheet's list is never beside a page. */
  private markCurrentRow(): void {
    const current = this.nav?.layout === 'modal' ? this.nav.page : null;
    for (const row of this.overlay.querySelectorAll<HTMLElement>('[data-settings-nav]')) {
      if (row.dataset.settingsNav === current) row.setAttribute('aria-current', 'page');
      else row.removeAttribute('aria-current');
    }
  }

  private renderNavGroup(group: NavGroup): string {
    const rows = group.rows.map((row) => {
      if (row.kind === 'sign-in') {
        return `
          <button type="button" class="us-account-card us-signin-row" data-settings-signin>
            <span class="us-avatar" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg></span>
            <span class="us-row-text">
              <span class="us-row-title">${escapeHtml(t('settings.signIn.label'))}</span>
              <span class="us-row-desc">${escapeHtml(t('settings.signIn.desc'))}</span>
            </span>
            <span class="us-row-chev" aria-hidden="true">›</span>
          </button>`;
      }
      const summary = row.summary ? escapeHtml(this.formatSummary(row.summary)) : '';
      const title = escapeHtml(t(row.labelKey));
      if (row.id === 'account') {
        return `
          <button type="button" class="us-account-card" data-settings-nav="account" id="us-nav-account">
            <span class="us-avatar" aria-hidden="true">${escapeHtml(this.accountInitials())}</span>
            <span class="us-row-text">
              <span class="us-row-title">${title}</span>
              <span class="us-row-desc" data-settings-summary>${summary}</span>
            </span>
            <span class="us-row-chev" aria-hidden="true">›</span>
          </button>`;
      }
      return `
        <li>
          <button type="button" class="us-row" data-settings-nav="${row.id}" id="us-nav-${row.id}">
            <span class="us-row-text">
              <span class="us-row-title">${title}${row.badge ? ' <span class="panel-pro-badge">PRO</span>' : ''}</span>
              ${row.descKey ? `<span class="us-row-desc">${escapeHtml(t(row.descKey))}</span>` : ''}
            </span>
            ${row.summary ? `<span class="us-row-value" data-settings-summary>${summary}</span>` : ''}
            <span class="us-row-chev" aria-hidden="true">›</span>
          </button>
        </li>`;
    }).join('');
    if (group.labelKey === null) return rows;
    const headingId = `us-group-${group.id}`;
    return `
      <section class="us-group" aria-labelledby="${headingId}">
        <h3 class="us-group-label" id="${headingId}">${escapeHtml(t(group.labelKey))}</h3>
        <ul class="us-list" role="list">${rows}</ul>
      </section>`;
  }

  private accountInitials(): string {
    const user = getAuthState().user;
    const source = user?.name?.trim() || user?.email || '';
    const words = source.split(/[\s@._-]+/).filter(Boolean);
    return words.slice(0, 2).map((word) => word.charAt(0).toUpperCase()).join('') || '?';
  }

  /** Patches each home row's summary in place, so a toggle never re-renders the list. */
  private refreshSummaries(): void {
    if (!this.overlay.classList.contains('active')) return;
    for (const group of buildNav(this.readFacts())) {
      for (const row of group.rows) {
        if (row.kind !== 'section' || !row.summary) continue;
        const el = this.overlay.querySelector(`[data-settings-nav="${row.id}"] [data-settings-summary]`);
        if (el) el.textContent = this.formatSummary(row.summary);
      }
    }
  }

  /** The single writer of navigation state. Effects come only from diffNav. */
  private dispatch(ev: NavEvent): void {
    const prev = this.nav;
    const next = reduceNav(prev, ev, this.readFacts());
    if (next === prev) {
      this.syncPageEntry();
      return;
    }
    const fx = diffNav(prev, next);
    // A relayout keeps the page, and the old layout's scroller no longer
    // holds its offset, so only a page change records one here. The scroll
    // listener has the offset from before the crossing.
    const pageChanged = prev === null || fx.enter !== null || fx.leave !== null;
    if (prev && pageChanged) this.scrollOffsets.set(prev.page ?? 'home', this.scroller(prev).scrollTop);
    this.nav = next;
    if (next.page !== null) this.recentPage = next.page;
    if (fx.leave) this.pages.get(fx.leave)?.mounted.leave?.();
    const entered = fx.enter ? this.ensurePage(fx.enter) : null;
    // Search belongs to the modal's sidebar; the sheet lists every row.
    if (next.layout === 'sheet' && this.navQuery !== '') this.clearSearch();
    this.reflectNav();
    // The phone sheet is a drill-in stack, so a page opens at its top there.
    // The home list, and every page in the modal, return to where they were left.
    if (pageChanged) {
      const drillIn = next.layout === 'sheet' && next.page !== null;
      this.scroller(next).scrollTop = drillIn ? 0 : this.scrollOffsets.get(next.page ?? 'home') ?? 0;
    } else if (ev.type === 'relayout') {
      this.scroller(next).scrollTop = this.scrollOffsets.get(next.page ?? 'home') ?? 0;
    }
    entered?.mounted.enter?.();
    // The sidebar keeps focus on the row a user picked; elsewhere the page heading takes it.
    const focusHeading = ev.type === 'open' || (ev.type === 'select' && next.layout === 'sheet');
    // A relayout can hide the focused control: the sidebar search, or the sheet's Back.
    const focused = document.activeElement;
    const focusLost = ev.type === 'relayout' && focused instanceof HTMLElement
      && this.overlay.contains(focused) && focused.closest('[hidden]') !== null;
    if (entered && focusHeading) {
      entered.el.querySelector<HTMLElement>('.us-page-title')?.focus({ preventScroll: true });
    } else if (focusLost && next.page !== null) {
      this.pages.get(next.page)?.el.querySelector<HTMLElement>('.us-page-title')?.focus({ preventScroll: true });
    } else if (fx.leave && next.page === null) {
      this.overlay.querySelector<HTMLElement>(`[data-settings-nav="${fx.leave}"]`)?.focus({ preventScroll: true });
    }
    this.syncPageEntry();
  }

  /** The layout the viewport calls for. Settings follows it on open and on resize. */
  private navLayout(): NavLayout {
    return isMobileDevice() ? 'sheet' : 'modal';
  }

  /**
   * Settings can open before the full catalogue loads (a deep link, or the
   * checkout return opening Account), and its keys are not in the boot shell.
   * Redraw the rows and heal the open pages in place, so typed input survives.
   */
  private readonly onTranslationsLoaded = (): void => {
    this.renderHome();
    replaceRawI18nKeyPlaceholders(this.overlay, t);
    const statusLine = this.overlay.querySelector('.upgrade-pro-status-line');
    if (statusLine) statusLine.textContent = this.planStatusLine(getSubscription());
    if (this.overlay.querySelector('.upgrade-pro-offer-line')) this.replaceUpgradeSection();
    // The deletion dialog sits on document.body, outside the overlay.
    if (this.deletionDialog) {
      replaceRawI18nKeyPlaceholders(this.deletionDialog, t);
      const label = this.deletionDialog.querySelector('.account-deletion-dialog-label');
      if (label) label.textContent = t('settings.account.deletion.phraseLabel', { phrase: DELETION_PHRASE });
    }
  };

  /**
   * Crossing the phone breakpoint redraws Settings in the other layout on the
   * same page. Settings opened in the desktop modal has no history entry, so a
   * window narrowed to the phone sheet registers it first.
   */
  private readonly onResize = (): void => {
    if (!this.historyRegistered && this.navLayout() === 'sheet') {
      this.historyRegistered = true;
      overlayHistory.open('settings', (origin) => this.close(origin));
    }
    this.dispatch({ type: 'relayout', layout: this.navLayout(), recent: this.recentPage });
  };

  /** The sheet scrolls as a whole; the modal scrolls its page pane beside a fixed sidebar. */
  private scroller(nav: NavState): HTMLElement {
    const selector = nav.layout === 'modal' ? '[data-settings-pages]' : '.unified-settings-modal';
    return this.overlay.querySelector<HTMLElement>(selector)!;
  }

  /** Empties the sidebar search and lists every row again. */
  private clearSearch(): void {
    this.navQuery = '';
    const search = this.overlay.querySelector<HTMLInputElement>('[data-settings-search]');
    if (search) search.value = '';
    this.renderHome();
  }

  /** Holds or releases the open page's history entry to match the page and layout. Idempotent. */
  private syncPageEntry(): void {
    if (pageEntryEffect(this.nav, this.historyRegistered) === 'hold') {
      this.pageEntry ??= overlayHistory.openCancelable('settings-section', this.onPageEntryClosed);
    } else {
      this.releasePageEntry();
    }
  }

  private releasePageEntry(): void {
    this.pageEntry?.cancel();
    this.pageEntry = null;
    overlayHistory.close('settings-section');
  }

  /** The manager removed the page entry: device Back, or the tab bar replacing Settings. */
  private readonly onPageEntryClosed = (origin: OverlayCloseOrigin): void => {
    this.pageEntry = null;
    // A replacement is the tab bar dismissing or replacing Settings next.
    if (origin !== 'history') return;
    // Back with the deletion dialog up acts like Escape: it closes the dialog
    // (never mid-deletion) and keeps the Account page.
    if (this.deletionDialog) {
      if (!this.deletionBusy) this.closeDeletionDialog();
      this.syncPageEntry();
      return;
    }
    this.dispatch({ type: 'back' });
  };

  /**
   * Account or entitlement change: every page may render differently, so
   * remount them all. The current page stays if it is still available.
   */
  private rebuild(runEnter: boolean): void {
    const focusWasInside = this.overlay.contains(document.activeElement);
    const before = this.nav?.page ?? null;
    const offset = this.nav ? this.scroller(this.nav).scrollTop : 0;
    this.disposePages();
    this.nav = reduceNav(this.nav, { type: 'facts-changed' }, this.readFacts());
    if (this.nav.page !== null) this.recentPage = this.nav.page;
    this.renderHome();
    const page = this.nav.page ? this.ensurePage(this.nav.page) : null;
    this.reflectNav();
    // Removing the old page can clamp the scroller's offset. A reader who
    // stays on the same page keeps their place.
    this.scroller(this.nav).scrollTop = this.nav.page === before ? offset : this.scrollOffsets.get(this.nav.page ?? 'home') ?? 0;
    if (runEnter) page?.mounted.enter?.();
    if (focusWasInside && !this.overlay.contains(document.activeElement)) {
      const target = page?.el.querySelector<HTMLElement>('.us-page-title')
        ?? this.overlay.querySelector<HTMLElement>('[data-settings-nav], [data-settings-signin]');
      target?.focus({ preventScroll: true });
    }
    this.syncPageEntry();
  }

  /**
   * Shows what the state says. The sheet shows the home list or one page
   * under a back button; the modal shows its sidebar beside the page.
   */
  private reflectNav(): void {
    const page = this.nav?.page ?? null;
    const sidebar = this.nav?.layout === 'modal';
    const homeShown = sidebar || page === null;
    const home = this.overlay.querySelector<HTMLElement>('[data-settings-home]');
    if (home) home.hidden = !homeShown;
    for (const [id, mounted] of this.pages) mounted.el.hidden = id !== page;
    const back = this.overlay.querySelector<HTMLElement>('[data-settings-back]');
    if (back) back.hidden = sidebar || page === null;
    const title = this.overlay.querySelector<HTMLElement>('[data-settings-title]');
    if (title) title.hidden = page !== null;
    const modal = this.overlay.querySelector<HTMLElement>('.unified-settings-modal');
    if (modal) modal.dataset.settingsDepth = page === null ? 'home' : 'page';
    this.markCurrentRow();
    if (homeShown) this.refreshSummaries();
  }

  private ensurePage(id: SettingsSectionId): { el: HTMLElement; mounted: MountedSection } {
    const existing = this.pages.get(id);
    if (existing) return existing;
    const el = document.createElement('section');
    el.className = 'us-page';
    el.id = `us-page-${id}`;
    el.dataset.settingsPage = id;
    el.setAttribute('aria-labelledby', `us-page-${id}-title`);
    el.hidden = true;
    setTrustedHtml(el, trustedHtml(
      `<h2 class="us-page-title" id="us-page-${id}-title" tabindex="-1">${escapeHtml(t(sectionLabelKey(id)))}</h2>`
      + '<div class="us-page-body" data-settings-body></div>',
      'settings page frame; escaped translation',
    ));
    this.overlay.querySelector('[data-settings-pages]')?.append(el);
    const body = el.querySelector<HTMLElement>('[data-settings-body]')!;
    const page = { el, mounted: this.mountFor(id)(body) };
    this.pages.set(id, page);
    return page;
  }

  private disposePages(): void {
    for (const page of this.pages.values()) {
      page.mounted.dispose();
      page.el.remove();
    }
    this.pages.clear();
  }

  private pageBody(id: SettingsSectionId): HTMLElement | null {
    return this.pages.get(id)?.el.querySelector<HTMLElement>('[data-settings-body]') ?? null;
  }

  private mountFor(id: SettingsSectionId): SectionMount {
    return isPreferenceSection(id) ? this.mountPreference(id) : this.shellMounts[id];
  }

  private mountPreference(id: PreferenceSectionId): SectionMount {
    return (body) => {
      const section = renderPreferenceSection(id, {
        isDesktopApp: this.config.isDesktopApp,
        onMapProviderChange: this.config.onMapProviderChange,
        onSettingSaved: () => {
          showToast(t('modals.settingsWindow.saved'));
          // The modal's sidebar stays in view, so its summaries follow at once.
          this.refreshSummaries();
        },
        isSignedIn: getAuthState().user !== null,
      });
      setTrustedHtml(body, trustedHtml(section.html, 'preference section; the renderer escapes every value'));
      return { dispose: section.attach(body) };
    };
  }

  /** One page body per shell section. Keyed by the registry, so a missing page fails the build. */
  private readonly shellMounts: { readonly [K in ShellSectionId]: SectionMount } = {
    account: (body) => {
      setTrustedHtml(body, trustedHtml(`
        <div class="billing-settings-intro">
          <h3>${escapeHtml(t('auth.planBilling'))}</h3>
          <p>${escapeHtml(t('settings.account.intro'))}</p>
        </div>
        ${this.renderUpgradeSection()}
        <div id="usEnterpriseSeats">${this.enterpriseSeatsSection.renderContent()}</div>
        <ul class="us-list us-signout" role="list">
          <li><button type="button" class="us-row" data-settings-signout><span class="us-row-text"><span class="us-row-title">${escapeHtml(t('settings.signOut'))}</span></span></button></li>
        </ul>
        ${this.renderAccountDataSection()}
        ${this.renderAccountDeletionSection()}
      `, 'account page; billing and seat sections escape their values'));
      return { enter: () => this.loadAccountSeats(), dispose: () => {} };
    },
    panels: (body) => {
      setTrustedHtml(body, trustedHtml(`
        <div class="unified-settings-region-wrapper">
          <div class="unified-settings-region-bar" id="usPanelCatBar"></div>
        </div>
        <div class="panels-search">
          <input type="text" placeholder="${t('header.filterPanels')}" aria-label="${t('header.filterPanels')}" value="${escapeHtml(this.panelFilter)}" />
        </div>
        <div class="panel-toggle-grid" id="usPanelToggles"></div>
        <div class="panels-footer">
          <span class="panels-status" id="usPanelsStatus" aria-live="polite"></span>
          <button class="panels-save-layout">${t('modals.story.save')}</button>
          <button class="panels-reset-layout" title="${t('header.resetLayoutTooltip')}" aria-label="${t('header.resetLayoutTooltip')}">${t('header.resetLayout')}</button>
        </div>
      `, 'panels page; filter value escaped'));
      this.renderPanelCategoryPills();
      this.renderPanelsTab();
      return { dispose: () => {} };
    },
    sources: (body) => {
      const applicablePresets = this.getApplicableTheaterPresets();
      setTrustedHtml(body, trustedHtml(`
        <div class="unified-settings-region-wrapper">
          <div class="unified-settings-region-bar" id="usRegionBar"></div>
        </div>
        ${applicablePresets.length > 0 ? `
        <div class="unified-settings-presets" id="usCoveragePresets">
          <span class="unified-settings-presets-label">${t('theaterPresets.label')}</span>
          ${applicablePresets.map(preset =>
            `<button type="button" class="unified-settings-region-pill unified-settings-preset-chip" data-preset-id="${preset.id}" title="${escapeHtml(t(preset.descriptionKey))}">${escapeHtml(t(preset.labelKey))}</button>`
          ).join('')}
        </div>
        ` : ''}
        <div class="sources-search">
          <input type="text" placeholder="${t('header.filterSources')}" aria-label="${t('header.filterSources')}" value="${escapeHtml(this.sourceFilter)}" />
        </div>
        <div class="sources-toggle-grid" id="usSourceToggles"></div>
        <div class="sources-footer">
          <span class="sources-counter" id="usSourcesCounter"></span>
          <button class="sources-select-all">${t('common.selectAll')}</button>
          <button class="sources-select-none">${t('common.selectNone')}</button>
        </div>
      `, 'sources page; preset labels and filter value escaped'));
      const refresh = () => {
        this.renderRegionPills();
        this.renderSourcesGrid();
        this.updateSourcesCounter();
      };
      refresh();
      // A Panels save can add or remove news categories, which changes the source list.
      return { enter: refresh, dispose: () => {} };
    },
    // Mounting on first entry keeps the getChannelsData() fetch off every
    // modal open for users who never visit this page.
    notifications: (body) => {
      const notifs = renderNotificationsSettings({ isSignedIn: getAuthState().user !== null });
      setTrustedHtml(body, trustedHtml(notifs.html, 'notifications settings; the renderer escapes every value'));
      return { dispose: notifs.attach(body) };
    },
    'api-keys': (body) => {
      // The self-host key block sits here because its copy sends users to API keys.
      const selfHostKeyHtml = this.renderSelfHostKeySection();
      this.selfHostKeyRenderedHtml = selfHostKeyHtml;
      setTrustedHtml(body, trustedHtml(
        `<div data-selfhost-key-host>${selfHostKeyHtml}</div><div data-api-keys-host>${this.renderApiKeysContent()}</div>`,
        'api keys page; key sections escape their values',
      ));
      this.attachSelfHostKeyHandlers();
      this.attachApiKeysHandlers();
      return {
        enter: () => {
          if (getAuthState().user && hasFeature('apiAccess')) void this.loadPlanLimitNotices();
          if (this.canManageKeys()) void this.loadApiKeys();
        },
        dispose: () => {},
      };
    },
    // Gated on `embedAccess`, NOT `apiAccess`: both Pro tiers are
    // `apiAccess: false`, so an apiAccess gate would hide embed keys from most
    // of the customers who bought embedding. A page of its own rather than a
    // section of API keys so the two credential classes never look
    // interchangeable.
    embeds: (body) => {
      setTrustedHtml(body, trustedHtml(this.renderEmbedKeysContent(), 'embeds page; key values escaped'));
      this.attachEmbedKeysHandlers();
      return {
        enter: () => {
          if (getAuthState().user && hasEmbedAccessForAccount(getAuthState().user?.role)) void this.loadEmbedKeys();
        },
        dispose: () => {},
      };
    },
    'mcp-clients': (body) => {
      setTrustedHtml(body, trustedHtml(this.renderMcpClientsContent(), 'AI agents page; client values escaped'));
      return {
        enter: () => {
          if (!this.canManageMcpClients()) return;
          void this.loadPlanLimitNotices();
          void this.loadMcpClients();
          this.startMcpQuotaPolling();
        },
        // No need to keep the quota timer running for a hidden page.
        leave: () => this.stopMcpQuotaPolling(),
        dispose: () => this.stopMcpQuotaPolling(),
      };
    },
    about: (body) => {
      setTrustedHtml(body, trustedHtml(`
        <div class="us-about">
          ${dashboardSiteLinksHtml(resolveDashboardSiteOrigin({
            isDesktopApp: this.config.isDesktopApp,
            hostname: window.location.hostname,
          }))}
          ${legalLinksHtml(WEB_APP_ORIGIN)}
        </div>
      `, 'about page; link helpers escape every href'));
      return { dispose: () => {} };
    },
  };

  /**
   * Desktop hands legal links to the OS browser (#5911 precedent). A plain
   * `target="_blank"` anchor inside the Tauri WebView opens another WebView
   * window with no chrome, which is how a user ends up stranded on the Terms
   * with no way back. Delegated on the overlay so it covers the legal row AND
   * every checkout-consent line rendered inside a tab panel, including the ones
   * re-rendered after this handler is attached.
   */
  private attachLegalLinkHandoff(): void {
    if (!this.config.isDesktopApp || this.legalLinkHandoffAttached) return;
    // The overlay element outlives every re-render, so an unguarded attach
    // would stack one listener per render and open N windows on one click.
    this.legalLinkHandoffAttached = true;
    this.overlay.addEventListener('click', (e) => {
      const link = closestEventTarget(e.target, `a[${LEGAL_LINK_ATTR}]`);
      const href = link instanceof HTMLAnchorElement ? link.href : '';
      if (!href) return;
      e.preventDefault();
      void openExternalUrl(href);
    });
  }

  // Pending state shown while the plan is still resolving — used both before
  // the entitlement snapshot arrives and, for an entitled owner, while the
  // subscription watch is still settling (#6772).
  private renderPlanCheckingState(): string {
    return `
        <div class="upgrade-pro-section upgrade-pro-loading" role="status" aria-live="polite">
          <div class="upgrade-pro-title">${escapeHtml(t('settings.account.checking.heading'))}</div>
          <div class="upgrade-pro-desc">${escapeHtml(t('settings.account.checking.desc'))}</div>
        </div>
      `;
  }

  /**
   * The in-place Pro Monthly → Pro Yearly switch. Shown to every active Pro
   * Monthly owner (a cancel-scheduled one gets the server's "resume first"
   * answer); the offer line only while the promotion runs and its figures
   * have loaded.
   */
  private renderProAnnualSwitch(sub: SubscriptionInfo | null, now: number): string {
    if (sub?.planKey !== PRO_ANNUAL_SWITCH_SOURCE_PLAN || sub.status !== 'active') return '';
    const promo = activePromo(now);
    let offerLine = '';
    if (promo) {
      this.scheduleSwitchPromoExpiry(promo);
      if (this.switchPromoPrices === undefined) this.loadSwitchPromoPrices(promo);
      const prices = this.switchPromoPrices;
      // Both go null together when the monthly comparison is unknown or weaker
      // than the direct discount; the line is then left out.
      if (prices && prices.savingsVsMonthlyPct !== null && prices.monthlyTotalCents !== null) {
        const line = buildSwitchPromoLine({
          listCents: prices.listCents,
          perMonthCents: prices.perMonthCents,
          monthlyTotalCents: prices.monthlyTotalCents,
          savingsVsMonthlyPct: prices.savingsVsMonthlyPct,
        }, t);
        offerLine = `<div class="upgrade-pro-offer-line">${escapeHtml(line)}</div>`;
      }
    }
    return `${offerLine}<button type="button" class="switch-to-yearly-btn">${escapeHtml(switchCopy(t).entryLabel)}</button>`;
  }

  // The switch dialog takes focus. When it is dismissed, focus goes back to
  // the button that opened it; a re-render may have replaced that button.
  private focusSwitchToYearlyButton(): void {
    if (!this.overlay.classList.contains('active')) return;
    const button = this.overlay.querySelector<HTMLButtonElement>('.switch-to-yearly-btn');
    if (button?.isConnected) button.focus();
  }

  // The switch stops applying the code at the end instant, so an open Settings
  // re-renders then and drops the offer line. Same timer as ProBanner's:
  // setTimeout clamps at 2^31-1 ms, so an early wake re-schedules.
  private switchPromoExpiryTimer: ReturnType<typeof setTimeout> | null = null;

  private scheduleSwitchPromoExpiry(promo: PromoCampaign): void {
    this.clearSwitchPromoExpiry();
    const delay = Math.min(Math.max(0, promo.endsAtMs - Date.now()), MAX_TIMER_MS);
    this.switchPromoExpiryTimer = setTimeout(() => {
      this.switchPromoExpiryTimer = null;
      if (!this.overlay.classList.contains('active')) return;
      if (Date.now() < promo.endsAtMs) {
        this.scheduleSwitchPromoExpiry(promo);
        return;
      }
      this.replaceUpgradeSection();
    }, delay);
  }

  private clearSwitchPromoExpiry(): void {
    if (this.switchPromoExpiryTimer !== null) clearTimeout(this.switchPromoExpiryTimer);
    this.switchPromoExpiryTimer = null;
  }

  // Catalog figures for the offer line, loaded on demand like ProBanner's so
  // the product facts stay out of this chunk; undefined until settled.
  private switchPromoPrices: PromoDisplayPrices | null | undefined;
  private switchPromoPricesLoad: Promise<void> | null = null;

  private loadSwitchPromoPrices(promo: PromoCampaign): void {
    this.switchPromoPricesLoad ??= import('../../shared/product-facts.generated.json')
      .then((module) => {
        const plans = (module.default ?? module).plans as Array<{ planKey: string; price: number | null }>;
        const priceOf = (planKey: string) => plans.find((plan) => plan.planKey === planKey)?.price ?? null;
        this.switchPromoPrices = promoDisplayPrices(promo, priceOf(promo.planKey), priceOf(promo.monthlyPlanKey));
      })
      .catch(() => {
        this.switchPromoPrices = null;
      })
      .then(() => this.replaceUpgradeSection());
  }

  /**
   * The in-place Pro → Pro Business upgrade, for every active owner of a plan
   * the server upgrades (a cancel-scheduled one gets the server's "resume
   * first" answer). Before this entry, the only way in was starting a Pro
   * Business checkout while already on Pro. English only, like its dialog.
   */
  private renderProBusinessUpgrade(sub: SubscriptionInfo | null): string {
    if (sub === null || !IN_PLACE_UPGRADE_SOURCE_PLANS.has(sub.planKey) || sub.status !== 'active') return '';
    const button = `<button type="button" class="upgrade-to-pro-business-btn">${escapeHtml(UPGRADE_ENTRY_LABEL)}</button>`;
    const nudge = getCorporateUpgradeNudge(sub, getAuthState().user?.email);
    if (!nudge) return button;
    return `
      <div class="upgrade-corporate-callout" data-corporate-upgrade-nudge="${escapeHtml(nudge.domain)}">
        <div class="upgrade-corporate-callout-title">${escapeHtml(corporateUpgradeHeading(nudge.domain))}</div>
        <div class="upgrade-corporate-callout-desc">${escapeHtml(CORPORATE_UPGRADE_DESC)}</div>
        ${button}
        <div class="upgrade-corporate-callout-team">${escapeHtml(CORPORATE_TEAM_SEATS_PREFIX)} <a class="upgrade-corporate-team-link" href="${WEB_APP_ORIGIN}/pro#pricing" target="_blank" rel="noopener">${escapeHtml(CORPORATE_TEAM_SEATS_LINK_LABEL)}</a></div>
      </div>
    `;
  }

  // The upgrade dialog takes focus; on dismissal it goes back to the button,
  // which a re-render may have replaced.
  private focusUpgradeToProBusinessButton(): void {
    if (!this.overlay.classList.contains('active')) return;
    const button = this.overlay.querySelector<HTMLButtonElement>('.upgrade-to-pro-business-btn');
    if (button?.isConnected) button.focus();
  }

  /**
   * The in-place individual Pro → API Starter switch, for every active owner
   * of a plan the server switches (a cancel-scheduled one gets the server's
   * "resume first" answer). English only, like the switch dialog it opens.
   */
  private renderApiStarterSwitch(sub: SubscriptionInfo | null): string {
    if (!this.ownsApiStarterSwitchSource(sub)) return '';
    return `<button type="button" class="switch-to-api-starter-btn">${escapeHtml(API_SWITCH_ENTRY_LABEL)}</button>`;
  }

  private ownsApiStarterSwitchSource(sub: SubscriptionInfo | null = getSubscription()): boolean {
    return sub !== null && API_STARTER_SWITCH_SOURCE_PLANS.has(sub.planKey) && sub.status === 'active';
  }

  // The switch dialog takes focus; on dismissal it goes back to the button,
  // which a re-render may have replaced.
  private focusSwitchToApiStarterButton(): void {
    if (!this.overlay.classList.contains('active')) return;
    const button = this.overlay.querySelector<HTMLButtonElement>('.switch-to-api-starter-btn');
    if (button?.isConnected) button.focus();
  }

  private renderUpgradeSection(): string {
    // Non-Dodo premium (API key / tester key / Clerk pro role without a
    // Convex subscription): neither "Upgrade" nor "Manage Billing" is
    // actionable. Still explain the account state here; a hidden billing
    // section would recreate the discoverability problem this tab fixes.
    if (!isEntitled() && hasPremiumAccess()) {
      return `
        <div class="upgrade-pro-section upgrade-pro-external" data-billing-state="external">
          <div class="upgrade-pro-title">${escapeHtml(t('settings.account.external.heading'))}</div>
          <div class="upgrade-pro-desc">${escapeHtml(t('settings.account.external.desc'))}</div>
        </div>
      `;
    }
    const sub = getSubscription();
    const billingState = deriveBillingUxState(sub, getEntitlementState(), Date.now());
    if (billingState === 'lapsed') {
      const planName = sub?.displayName ?? 'Pro';
      return `
        <div class="upgrade-pro-section upgrade-pro-lapsed" data-billing-state="lapsed">
          <div class="upgrade-pro-title">${escapeHtml(t('components.billingState.resubscribe'))}: ${escapeHtml(planName)}</div>
          <div class="upgrade-pro-desc">${escapeHtml(t('components.billingState.lapsedDesc'))}</div>
          <a class="upgrade-pro-cta-link" href="${WEB_APP_ORIGIN}${getReactivationHref(sub?.planKey)}" target="_blank" rel="noopener">${escapeHtml(t('components.billingState.resubscribe'))} →</a>
        </div>
      `;
    }
    // A failed renewal past its access grace: Pro is paused, but the
    // subscription still blocks a new checkout while Dodo retries the card, so
    // "Upgrade to Pro" below would end at a duplicate-subscription 409. The
    // fix is updating the card in the billing portal.
    if (billingState === 'on_hold' && sub && !isEntitled()) {
      return `
        <div class="upgrade-pro-section upgrade-pro-paused" data-billing-state="on_hold" data-billing-tone="attention">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
            <span class="upgrade-pro-tone-dot"></span>
            <span class="upgrade-pro-plan-name">${escapeHtml(sub.displayName ?? 'Pro')}</span>
          </div>
          <div class="upgrade-pro-desc">${escapeHtml(t('components.billingState.onHoldDesc'))}</div>
          <button class="manage-billing-btn manage-billing-btn-primary">${escapeHtml(t('components.billingState.updatePayment'))}</button>
        </div>
      `;
    }
    // Signed-in user whose Convex entitlement snapshot has not arrived yet.
    // Rendering "Upgrade to Pro" in this window is how paying users click through to
    // /api/create-checkout and hit 409 duplicate_subscription — same race
    // as the 2026-04-17/18 panel-overlay incident fixed in panel-gating.ts,
    // different surface. The verification service stays pending across the
    // complete Clerk/Convex retry schedule and publishes unavailable only
    // after a terminal handoff or subscription failure.
    const verificationStatus = getEntitlementVerificationStatus();
    if (
      getAuthState().user
      && getEntitlementState() === null
      && (verificationStatus === 'idle' || verificationStatus === 'pending')
    ) {
      return this.renderPlanCheckingState();
    }
    if (isEntitled()) {
      const sub = getSubscription();
      // A Pro owner's entitlement snapshot can arrive before their own
      // subscription watch settles. In that window getSubscription() is null
      // but the user is NOT a Business invitee — falling through would render
      // "Billing is managed by your plan owner" and hide Manage Billing from a
      // paying owner. Treat an unresolved watch like the pending state above;
      // the invitee copy below is reserved for a *settled* null (#6772).
      if (sub === null && !isSubscriptionLoaded()) {
        return this.renderPlanCheckingState();
      }
      const planName = sub?.displayName ?? 'Pro';
      const now = Date.now();
      // A Business Pro grant invitee has no own subscription row (sub === null)
      // but IS entitled (we're inside the isEntitled() branch) — they hold a
      // grant that is working, so paint them like an active plan.
      const tone: BillingStatusTone = sub === null
        ? 'active'
        : getSubscriptionStatusTone(sub, now);

      const hasOwnSubscription = sub !== null;
      const statusLine = this.planStatusLine(sub);

      return `
        <div class="upgrade-pro-section upgrade-pro-active" data-billing-tone="${tone}">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:${statusLine ? '8' : '0'}px;">
            <span class="upgrade-pro-tone-dot"></span>
            <span class="upgrade-pro-plan-name">${escapeHtml(planName)}</span>
          </div>
          ${statusLine ? `<div class="upgrade-pro-status-line">${escapeHtml(statusLine)}</div>` : ''}
          ${sub?.planKey === 'api_starter' ? `<button class="upgrade-to-business-btn" style="margin-right:8px;">${escapeHtml(t('settings.account.upgradeToBusiness'))}</button>` : ''}
          ${this.renderProAnnualSwitch(sub, now)}
          ${this.renderProBusinessUpgrade(sub)}
          ${this.renderApiStarterSwitch(sub)}
          ${hasOwnSubscription ? `<button class="manage-billing-btn">${escapeHtml(t('components.billingState.manageBilling'))}</button>` : ''}
        </div>
        ${hasOwnSubscription ? `<div id="usBusinessSeats">${this.businessSeatsSection.renderContent()}</div>` : ''}
      `;
    }

    // A terminal auth/subscription failure still does not prove the user is
    // free. Keep checkout unavailable, offer a fresh verification attempt,
    // and retain the safe /pro link in a separate tab.
    if (getAuthState().user && getEntitlementState() === null) {
      return `
        <div class="upgrade-pro-section upgrade-pro-fallback">
          <div class="upgrade-pro-title">${escapeHtml(t('settings.account.unavailable.heading'))}</div>
          <div class="upgrade-pro-desc">${escapeHtml(t('settings.account.unavailable.desc'))}</div>
          <button class="manage-billing-btn retry-plan-status-btn" style="margin-bottom:8px;">${escapeHtml(t('components.checkoutFailureBanner.retry'))}</button>
          <a class="upgrade-pro-cta-link" href="${WEB_APP_ORIGIN}/pro" target="_blank" rel="noopener">${escapeHtml(t('modals.settingsWindow.worldMonitor.register.submitBtn'))} →</a>
        </div>
      `;
    }

    return `
      <div class="upgrade-pro-section" data-billing-state="free">
        <div class="upgrade-pro-title">${escapeHtml(t('settings.account.free.heading'))}</div>
        <div class="upgrade-pro-desc">${escapeHtml(t('settings.account.free.desc'))}</div>
        <button class="upgrade-pro-cta">${escapeHtml(t('premium.upgradeToPro'))}</button>
      </div>
    `;
  }

  private renderAccountDataSection(): string {
    return `
      <section class="account-data-zone" data-account-data>
        <h3 class="account-data-title">${escapeHtml(t('settings.account.dataExport.heading'))}</h3>
        <p class="account-data-desc">${escapeHtml(t('settings.account.dataExport.desc'))}</p>
        <button type="button" class="account-data-btn" data-download-account-data${this.accountDataBusy ? ' disabled' : ''}>${escapeHtml(this.accountDataButtonLabel())}</button>
      </section>
    `;
  }

  private accountDataButtonLabel(): string {
    return t(this.accountDataBusy ? 'settings.account.dataExport.preparing' : 'settings.account.dataExport.button');
  }

  /** Settings can be closed and reopened mid-download, so update whichever button is mounted now. */
  private syncAccountDataButton(): void {
    const button = this.overlay.querySelector<HTMLButtonElement>('[data-download-account-data]');
    if (!button) return;
    button.disabled = this.accountDataBusy;
    button.textContent = this.accountDataButtonLabel();
  }

  private async downloadAccountData(): Promise<void> {
    if (this.accountDataBusy) return;
    this.accountDataBusy = true;
    this.syncAccountDataButton();
    try {
      await downloadOwnAccountExport();
    } catch (err) {
      console.warn('[settings] account data export failed', err);
      showToast(t('settings.account.dataExport.failed'));
    } finally {
      this.accountDataBusy = false;
      this.syncAccountDataButton();
    }
  }

  private renderAccountDeletionSection(): string {
    return `
      <section class="account-deletion-zone" data-account-deletion>
        <h3 class="account-deletion-title">${escapeHtml(t('settings.account.deletion.heading'))}</h3>
        <p class="account-deletion-desc">${escapeHtml(t('settings.account.deletion.desc'))}</p>
        <button type="button" class="delete-account-btn" data-delete-account>${escapeHtml(t('settings.account.deletion.heading'))}</button>
      </section>
    `;
  }

  private syncDeletionConfirmEnabled(): void {
    const overlay = this.deletionDialog;
    if (!overlay) return;
    const input = overlay.querySelector<HTMLInputElement>('[data-deletion-phrase]');
    const confirm = overlay.querySelector<HTMLButtonElement>('[data-deletion-confirm]');
    if (!input || !confirm) return;
    confirm.disabled = this.deletionBusy || input.value.trim() !== DELETION_PHRASE;
    input.disabled = this.deletionBusy;
    const error = overlay.querySelector('[data-deletion-error]');
    if (error) error.textContent = this.deletionError;
  }

  /**
   * The plan status sentence under the plan name. The catalogue-load handler
   * redraws it too, because the raw-key healer cannot restore its date.
   */
  private planStatusLine(sub: SubscriptionInfo | null): string {
    // An invitee holding a Business Pro grant has Pro features but no own
    // subscription row: they hold a grant, so the billing surface stays
    // owner-only and the Manage Billing CTA (a Dodo 404) is not shown.
    if (sub === null) return t('settings.account.status.ownerManaged');
    if (!sub.currentPeriodEnd) return '';
    const dateStr = new Date(sub.currentPeriodEnd).toLocaleDateString(getLocale());
    if (sub.status === 'active') {
      return sub.cancelAtPeriodEnd
        ? t('settings.account.status.cancelScheduled', { date: dateStr })
        : t('settings.account.status.renews', { date: dateStr });
    }
    if (sub.status === 'on_hold') return t('settings.account.status.onHold');
    if (sub.status === 'cancelled') return t('settings.account.status.cancelled', { date: dateStr });
    if (sub.status === 'expired') return t('settings.account.status.expired');
    // A status this client does not model yet. Callers are inside the
    // isEntitled() branch, so access is working: say only that, and point at
    // the billing portal instead of leaving the `unknown` tone as a bare dot.
    return t('settings.account.status.unknown');
  }

  private openDeletionDialog(): void {
    if (this.deletionDialog || this.deletionBusy) return;
    this.deletionError = '';
    const overlay = document.createElement('div');
    this.deletionDialog = overlay;
    overlay.className = 'account-deletion-dialog-overlay active';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    declareOverlay(overlay, { reload: 'blocking' });
    overlay.setAttribute('aria-labelledby', 'account-deletion-dialog-title');
    setTrustedHtml(
      overlay,
      trustedHtml(
        `
      <div class="account-deletion-dialog">
        <h2 id="account-deletion-dialog-title" class="account-deletion-dialog-title">${escapeHtml(t('settings.account.deletion.dialogTitle'))}</h2>
        <p class="account-deletion-dialog-copy">${escapeHtml(t('settings.account.deletion.dialogCopy'))}</p>
        <label class="account-deletion-dialog-label" for="account-deletion-phrase">${escapeHtml(t('settings.account.deletion.phraseLabel', { phrase: DELETION_PHRASE }))}</label>
        <input id="account-deletion-phrase" class="account-deletion-dialog-input" data-deletion-phrase type="text" autocomplete="off" spellcheck="false" />
        <p class="account-deletion-dialog-error" data-deletion-error role="alert"></p>
        <div class="account-deletion-dialog-actions">
          <button type="button" class="confirm-dialog-btn" data-deletion-cancel>${escapeHtml(t('common.cancel'))}</button>
          <button type="button" class="confirm-dialog-btn confirm-dialog-confirm" data-deletion-confirm disabled>${escapeHtml(t('settings.account.deletion.heading'))}</button>
        </div>
      </div>
    `,
        'account deletion confirm dialog; escaped translations',
      ),
    );
    overlay.addEventListener('click', (event) => {
      const target = getEventElement(event.target);
      if (!target) return;
      if (target === overlay || target.closest('[data-deletion-cancel]')) {
        if (!this.deletionBusy) this.closeDeletionDialog();
        return;
      }
      if (target.closest('[data-deletion-confirm]')) {
        void this.confirmAccountDeletion();
      }
    });
    const input = overlay.querySelector<HTMLInputElement>('[data-deletion-phrase]');
    this.deletionPhraseHandler = () => this.syncDeletionConfirmEnabled();
    input?.addEventListener('input', this.deletionPhraseHandler);
    document.body.appendChild(overlay);
    this.syncDeletionConfirmEnabled();
    // aria-modal is a promise to the keyboard: without a trap, Tab walks out
    // of a destructive-action dialog into the settings modal behind it, which
    // is still interactive. Escape stays with escapeHandler (no onEscape here)
    // so an in-flight deletion still cannot be dismissed.
    this.deletionFocusTrap = createFocusTrap(overlay, { initialFocus: () => input });
    this.deletionFocusTrap.activate();
  }

  private closeDeletionDialog(): void {
    const overlay = this.deletionDialog;
    if (!overlay) return;
    const input = overlay.querySelector<HTMLInputElement>('[data-deletion-phrase]');
    if (input && this.deletionPhraseHandler) {
      input.removeEventListener('input', this.deletionPhraseHandler);
    }
    this.deletionPhraseHandler = null;
    // Deactivate before the node leaves the document so the trap can hand
    // focus back to the [data-delete-account] button that opened it.
    this.deletionFocusTrap?.deactivate();
    this.deletionFocusTrap = null;
    overlay.remove();
    this.deletionDialog = null;
    this.deletionBusy = false;
    this.deletionError = '';
  }

  private async confirmAccountDeletion(): Promise<void> {
    const overlay = this.deletionDialog;
    const input = overlay?.querySelector<HTMLInputElement>('[data-deletion-phrase]');
    if (!overlay || !input || input.value.trim() !== DELETION_PHRASE || this.deletionBusy) return;
    this.deletionBusy = true;
    this.deletionError = '';
    this.syncDeletionConfirmEnabled();
    try {
      await requestOwnAccountDeletion();
      this.closeDeletionDialog();
      // Tear down directly rather than via close(): the account is gone, so an
      // unsaved draft in another panel has nothing to be saved to, and close()
      // would stop to ask "discard changes?" for it while signOut() proceeds.
      this.teardownSettings('control');
      await signOut();
      showToast(t('settings.account.deletion.deleted'));
    } catch (err) {
      const message = err instanceof Error ? err.message : t('settings.account.deletion.failed');
      if (message.includes('Account changed')) {
        // Only speak if this attempt still owns the dialog. When the account
        // switch already tore it down, the user has moved on and a late
        // "Account changed... Try again." is about a request they no longer
        // remember starting.
        const stillOurs = this.deletionDialog === overlay;
        this.closeDeletionDialog();
        if (stillOurs) showToast(message);
        return;
      }
      // The dialog is the only place the error text renders, and an account
      // switch can tear it down mid-await. Without this fallback the failure
      // is written into a detached overlay and the user is told nothing.
      if (!this.deletionDialog) {
        showToast(message);
        return;
      }
      // The server is still working when the poll gives up — its external
      // retry ladder outlasts the client timeout by design. Clearing the
      // phrase leaves Confirm disabled so the reflex second submission is not
      // one click away, while still releasing the busy latch so the dialog can
      // be dismissed; re-submitting takes a deliberate re-type.
      if (message.includes('still running')) {
        this.deletionBusy = false;
        this.deletionError = message;
        const phrase = this.deletionDialog
          ?.querySelector<HTMLInputElement>('[data-deletion-phrase]');
        if (phrase) phrase.value = '';
        this.syncDeletionConfirmEnabled();
        return;
      }
      this.deletionBusy = false;
      this.deletionError = message;
      this.syncDeletionConfirmEnabled();
    }
  }

  // Business Pro seats (#4634/#4635) state/render/handlers live in
  // BusinessSeatsSection — see this.businessSeatsSection.

  private handleUpgradeClick(): void {
    // Defense in depth: re-check at click time so a late-arriving "you're a
    // paying user" snapshot routes to the billing portal instead of creating
    // a second checkout against an active subscription.
    if (isEntitled()) {
      this.close();
      const reservedWin = prereserveBillingPortalTab();
      void openBillingPortal(reservedWin).then((result) => {
        // The portal session exists but no window opened (native handoff
        // refused and the browser fallback was blocked). Saying nothing here
        // reads as a dead click on a paid feature.
        if (result.outcome === 'open-failed') {
          showToast(t('settings.account.portal.openFailed'));
          return;
        }
        if (result.outcome === 'no-customer') {
          showToast(t('settings.account.portal.unavailable'));
        }
      });
      return;
    }
    this.close();
    import('@/services/upgrade-flow').then(m => m.openUpgradePlans()).catch(() => {
      void openExternalUrl(`${WEB_APP_ORIGIN}/pro`);
    });
  }

  private categoryMatchesVariant(catDef: { variants?: string[] }): boolean {
    return !catDef.variants || catDef.variants.includes(SITE_VARIANT);
  }

  private getAvailablePanelCategories(): Array<{ key: string; label: string }> {
    return [
      { key: 'all', label: t('header.sourceRegionAll') },
      ...getVariantPanelCategories(this.config.getPanelSettings(), SITE_VARIANT, { includeDisabled: true })
        .map(({ key, labelKey }) => ({ key, label: t(labelKey) })),
    ];
  }

  /** Every panel the Panels page can list, before the category and filter narrow it. */
  private listedPanelEntries(): Array<[string, PanelConfig]> {
    return Object.entries(this.draftPanelSettings)
      .filter(([key]) => (key !== 'runtime-config' || this.config.isDesktopApp) && !key.startsWith('cw-'));
  }

  // Preserve saved config for dynamic cw-* panels; unknown keys should not
  // collapse to getEffectivePanelConfig's disabled synthetic fallback.
  private resolvePanel(key: string, panel: PanelConfig): PanelConfig {
    return ALL_PANELS[key] ? getEffectivePanelConfig(key, SITE_VARIANT) : panel;
  }

  private getVisiblePanelEntries(): Array<[string, PanelConfig]> {
    let entries = this.listedPanelEntries();

    if (this.activePanelCategory !== 'all') {
      const catDef = PANEL_CATEGORY_MAP[this.activePanelCategory];
      if (catDef) {
        if (!this.categoryMatchesVariant(catDef)) {
          return [];
        }
        const allowed = new Set(catDef.panelKeys);
        entries = entries.filter(([key]) => allowed.has(key));
      }
    }

    if (this.panelFilter) {
      const lower = this.panelFilter.toLowerCase();
      entries = entries.filter(([key, panel]) => {
        const name = this.resolvePanel(key, panel).name ?? panel.name;
        return key.toLowerCase().includes(lower) ||
          name.toLowerCase().includes(lower) ||
          this.config.getLocalizedPanelName(key, name).toLowerCase().includes(lower);
      });
    }

    return entries;
  }

  private renderPanelCategoryPills(): void {
    const bar = this.overlay.querySelector('#usPanelCatBar');
    if (!bar) return;

    const categories = this.getAvailablePanelCategories();
    setTrustedHtml(bar, trustedHtml(categories.map(c =>
      `<button class="unified-settings-region-pill${this.activePanelCategory === c.key ? ' active' : ''}" data-panel-cat="${c.key}">${escapeHtml(c.label)}</button>`
    ).join(''), "legacy direct innerHTML migration"));
  }

  private renderPanelsTab(): void {
    const container = this.overlay.querySelector('#usPanelToggles');
    if (!container) return;

    const savedSettings = this.config.getPanelSettings();
    const pro = isProUser();
    const entries = this.getVisiblePanelEntries();
    const panelFontScaleLabel = t('preferences.panelFontScale', { defaultValue: 'Text size' });
    const followGlobalFontScaleLabel = t('preferences.followGlobalFontScale', { defaultValue: 'Use global' });
    setTrustedHtml(container, trustedHtml(entries.length === 0
      ? `<p class="us-search-empty" role="status">${escapeHtml(t('modals.search.noResults'))}</p>`
      : entries.map(([key, panel]) => {
      const resolvedPanel = this.resolvePanel(key, panel);
      const entitled = isPanelEntitled(key, resolvedPanel, pro);
      const locked = !entitled;
      const changed = !locked && this.isPanelDraftChanged(key, panel, savedSettings);
      const displayName = this.config.getLocalizedPanelName(key, resolvedPanel.name ?? panel.name);
      const a11yState = getPanelToggleA11yState(locked, panel.enabled, displayName);
      // Sandboxed MCP iframes cannot inherit the host panel's CSS scale.
      const supportsPanelFontScale = key !== 'map' && !key.startsWith('mcp-');
      const on = panel.enabled && !locked;
      return `
        <div class="panel-settings-item${supportsPanelFontScale ? ' has-font-scale' : ''}">
          <button type="button" class="panel-toggle-item ${on ? 'active' : ''}${changed ? ' changed' : ''}${locked ? ' pro-locked' : ''}" data-panel="${escapeHtml(key)}" ${a11yState.role === null ? '' : `role="${a11yState.role}"`} ${a11yState.ariaChecked === null ? '' : `aria-checked="${a11yState.ariaChecked}"`} ${a11yState.ariaLabel === null ? '' : `aria-label="${escapeHtml(a11yState.ariaLabel)}"`} ${locked ? 'data-pro-locked="1"' : ''}>
            <span class="panel-toggle-label">${escapeHtml(displayName)}</span>
            ${(locked || resolvedPanel.premium) ? '<span class="panel-toggle-pro-badge" aria-hidden="true">PRO</span>' : ''}
            <span class="panel-toggle-switch" aria-hidden="true"></span>
          </button>
          ${supportsPanelFontScale ? `<label class="panel-font-scale-control">
            <span class="panel-font-scale-value" data-panel-scale-summary aria-hidden="true">${escapeHtml(panelFontScaleSummary(panel.fontScale))}</span>
            <select data-panel-font-scale="${escapeHtml(key)}" aria-label="${escapeHtml(`${displayName}: ${panelFontScaleLabel}`)}"${locked ? ' disabled' : ''}>
              <option value="global"${panel.fontScale === undefined ? ' selected' : ''}>${escapeHtml(followGlobalFontScaleLabel)}</option>
              ${FONT_SCALE_STEPS.map(scale => `<option value="${scale}"${panel.fontScale === scale ? ' selected' : ''}>${fontScaleLabel(scale)}</option>`).join('')}
            </select>
          </label>` : ''}
        </div>
      `;
    }).join(''), "legacy direct innerHTML migration"));

    this.updatePanelsFooter();
  }

  private clonePanelSettings(source: Record<string, PanelConfig> = this.config.getPanelSettings()): Record<string, PanelConfig> {
    const cloned: Record<string, PanelConfig> = Object.fromEntries(
      Object.entries(source).map(([key, panel]) => [key, { ...panel }]),
    );
    for (const key of Object.keys(ALL_PANELS)) {
      if (!(key in cloned)) {
        const config = getEffectivePanelConfig(key, SITE_VARIANT);
        cloned[key] = { ...config, enabled: isPanelInVariantDefaults(key) && config.enabled };
      }
    }
    return cloned;
  }

  private resetPanelDraft(): void {
    this.draftPanelSettings = this.clonePanelSettings();
    this.panelsJustSaved = false;
  }

  private getSavedPanelEnabled(key: string, savedSettings: Record<string, PanelConfig>): boolean {
    const savedPanel = savedSettings[key];
    if (savedPanel) return savedPanel.enabled;
    return Boolean(ALL_PANELS[key]) && isPanelInVariantDefaults(key) && getEffectivePanelConfig(key, SITE_VARIANT).enabled;
  }

  private getSavedPanelFontScale(
    key: string,
    savedSettings: Record<string, PanelConfig>,
  ): PanelConfig['fontScale'] {
    return savedSettings[key]?.fontScale;
  }

  private isPanelDraftChanged(
    key: string,
    panel: PanelConfig,
    savedSettings: Record<string, PanelConfig>,
  ): boolean {
    return this.getSavedPanelEnabled(key, savedSettings) !== panel.enabled
      || this.getSavedPanelFontScale(key, savedSettings) !== panel.fontScale;
  }

  private hasPendingPanelChanges(): boolean {
    const savedSettings = this.config.getPanelSettings();
    return Object.entries(this.draftPanelSettings).some(
      ([key, panel]) => this.isPanelDraftChanged(key, panel, savedSettings),
    );
  }

  private toggleDraftPanel(key: string): void {
    const panel = this.draftPanelSettings[key];
    if (!panel) return;
    // Preserve saved config for dynamic cw-* panels; unknown keys should not
    // collapse to getEffectivePanelConfig's disabled synthetic fallback.
    const resolvedPanel = ALL_PANELS[key] ? getEffectivePanelConfig(key, SITE_VARIANT) : panel;
    if (!panel.enabled && !isPanelEntitled(key, resolvedPanel, isProUser())) return;
    if (!panel.enabled && !isProUser() && isFreePanelCapCounted(key, resolvedPanel)) {
      const enabledCount = countFreePanelCapUsage(this.draftPanelSettings);
      if (enabledCount >= FREE_MAX_PANELS) {
        showToast(t('modals.settingsWindow.freePanelLimit', { max: String(FREE_MAX_PANELS) }));
        return;
      }
    }
    panel.enabled = !panel.enabled;
    this.panelsJustSaved = false;
    this.renderPanelsTab();
  }

  private savePanelChanges(): void {
    if (!this.hasPendingPanelChanges()) return;
    this.config.savePanelSettings(Object.fromEntries(Object.entries(this.draftPanelSettings).map(([k, v]) => [k, { ...v }])));
    this.draftPanelSettings = this.clonePanelSettings();
    this.panelsJustSaved = true;
    this.renderPanelsTab();
    if (this.savedTimeout) clearTimeout(this.savedTimeout);
    this.savedTimeout = setTimeout(() => {
      this.panelsJustSaved = false;
      this.savedTimeout = null;
      this.updatePanelsFooter();
    }, 2000);
  }

  private updatePanelsFooter(): void {
    const status = this.overlay.querySelector<HTMLElement>('#usPanelsStatus');
    const saveButton = this.overlay.querySelector<HTMLButtonElement>('.panels-save-layout');
    const hasPendingChanges = this.hasPendingPanelChanges();

    if (saveButton) {
      saveButton.disabled = !hasPendingChanges;
    }

    if (status) {
      status.textContent = this.panelsJustSaved ? t('modals.settingsWindow.saved') : '';
      status.classList.toggle('visible', this.panelsJustSaved);
    }
  }

  private getAvailableRegions(): Array<{ key: string; label: string }> {
    // A region pill shows when at least one of its sources is actually being
    // loaded — getAllSourceNames() covers the active preset PLUS any cross-
    // variant panels the user enabled, so customized-in regions appear too.
    const allowed = new Set(this.config.getAllSourceNames());
    const regions: Array<{ key: string; label: string }> = [
      { key: 'all', label: t('header.sourceRegionAll') }
    ];

    for (const [regionKey, regionDef] of Object.entries(SOURCE_REGION_MAP)) {
      if (regionKey === 'intel') {
        if (INTEL_SOURCES.length > 0) {
          regions.push({ key: regionKey, label: t(regionDef.labelKey) });
        }
        continue;
      }
      const hasFeeds = regionDef.feedKeys.some(fk =>
        (CANONICAL_FEEDS[fk] ?? []).some(f => allowed.has(f.name)));
      if (hasFeeds) {
        regions.push({ key: regionKey, label: t(regionDef.labelKey) });
      }
    }

    return regions;
  }

  private getSourcesByRegion(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    // Resolve region membership from CANONICAL_FEEDS (the all-variant union),
    // then intersect with the sources actually loaded — getAllSourceNames()
    // already covers the active preset + any custom panels the user enabled —
    // so a customized-in panel's sources show under their proper region pill,
    // not just the 'all' view.
    const allowed = new Set(this.config.getAllSourceNames());

    for (const [regionKey, regionDef] of Object.entries(SOURCE_REGION_MAP)) {
      const sources: string[] = [];
      if (regionKey === 'intel') {
        INTEL_SOURCES.forEach(f => sources.push(f.name));
      } else {
        for (const fk of regionDef.feedKeys) {
          for (const f of CANONICAL_FEEDS[fk] ?? []) {
            if (allowed.has(f.name)) sources.push(f.name);
          }
        }
      }
      if (sources.length > 0) {
        map.set(regionKey, sources.sort((a, b) => a.localeCompare(b)));
      }
    }

    return map;
  }

  private getVisibleSourceNames(): string[] {
    let sources: string[];
    if (this.activeSourceRegion === 'all') {
      sources = this.config.getAllSourceNames();
    } else {
      const byRegion = this.getSourcesByRegion();
      sources = byRegion.get(this.activeSourceRegion) || [];
    }

    if (this.sourceFilter) {
      const lower = this.sourceFilter.toLowerCase();
      sources = sources.filter(s => s.toLowerCase().includes(lower));
    }

    return sources;
  }

  private renderRegionPills(): void {
    const bar = this.overlay.querySelector('#usRegionBar');
    if (!bar) return;

    const regions = this.getAvailableRegions();
    setTrustedHtml(bar, trustedHtml(regions.map(r =>
      `<button class="unified-settings-region-pill${this.activeSourceRegion === r.key ? ' active' : ''}" data-region="${r.key}">${escapeHtml(r.label)}</button>`
    ).join(''), "legacy direct innerHTML migration"));
  }

  private renderSourcesGrid(): void {
    const container = this.overlay.querySelector('#usSourceToggles');
    if (!container) return;

    const sources = this.getVisibleSourceNames();
    const disabled = this.config.getDisabledSources();

    setTrustedHtml(container, trustedHtml(sources.map(source => {
      const isEnabled = !disabled.has(source);
      const escaped = escapeHtml(source);
      return `
        <button type="button" class="source-toggle-item ${isEnabled ? 'active' : ''}" aria-pressed="${isEnabled}" data-source="${escaped}">
          <div class="source-toggle-checkbox" aria-hidden="true">${isEnabled ? '\u2713' : ''}</div>
          <span class="source-toggle-label">${escaped}</span>
        </button>
      `;
    }).join(''), "legacy direct innerHTML migration"));
  }

  private updateSourcesCounter(): void {
    const counter = this.overlay.querySelector('#usSourcesCounter');
    if (!counter) return;

    const disabled = this.config.getDisabledSources();
    const allSources = this.config.getAllSourceNames();
    const enabledTotal = allSources.filter(name => !disabled.has(name)).length;

    counter.textContent = t('header.sourcesEnabled', { enabled: String(enabledTotal), total: String(allSources.length) });
  }

  /**
   * Presets with at least one source that resolves in the runtime-known
   * source set. Narrow variants (or disabled news panels) can leave a preset
   * with nothing to enable — those chips are dead, so don't offer them.
   */
  private getApplicableTheaterPresets(): readonly TheaterPreset[] {
    const known = new Set(this.config.getAllSourceNames());
    return THEATER_PRESETS.filter((preset) => resolveTheaterPresetSources(preset, known).length > 0);
  }

  /**
   * Theater coverage preset (#5956): additively enable the preset's sources.
   * Uses the same bulk primitive as select-all, so persistence, the free
   * source cap, and cloud sync behave identically; unrelated sources are
   * never touched.
   */
  private applyCoveragePreset(presetId: string): void {
    const preset = getTheaterPreset(presetId);
    if (!preset) return;

    const known = new Set(this.config.getAllSourceNames());
    const resolvable = resolveTheaterPresetSources(preset, known);
    const toEnable = getTheaterPresetEnableList(preset, this.config.getDisabledSources(), known);
    const label = t(preset.labelKey);

    // Zero resolvable sources (narrow variant or unloaded panels) is not the
    // same as "already applied" — say so. Normally unreachable because the
    // chips row only renders applicable presets; kept as a defensive guard.
    if (resolvable.length === 0) {
      showToast(t('theaterPresets.unavailable', { preset: label }));
      return;
    }

    if (toEnable.length === 0) {
      showToast(t('theaterPresets.alreadyApplied', { preset: label }));
      return;
    }

    // setSourcesEnabled no-ops (with its own free-cap toast) when the free
    // source cap would be exceeded — only re-render and claim success when
    // state actually changed.
    const disabledSizeBefore = this.config.getDisabledSources().size;
    this.config.setSourcesEnabled(toEnable, true);
    if (this.config.getDisabledSources().size !== disabledSizeBefore) {
      this.renderSourcesGrid();
      this.updateSourcesCounter();
      showToast(t('theaterPresets.applied', { preset: label, count: String(toEnable.length) }));
    }
  }

  private async loadPlanLimitNotices(): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request || this.planLimitNoticesLoading) return;
    this.planLimitNoticesLoading = true;
    this.planLimitNoticesError = '';
    try {
      const notices = await listCurrentPlanLimitNotices();
      if (!this.isAccountRequestCurrent(request)) return;
      this.planLimitNotices = notices;
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      console.warn('[settings] Failed to load API plan-limit notices:', err);
      this.planLimitNoticesError = err instanceof Error
        ? err.message
        : 'Failed to load API plan-limit notices';
    } finally {
      if (this.isAccountRequestCurrent(request)) {
        this.planLimitNoticesLoading = false;
        this.renderPlanLimitNoticeBlocks();
      }
    }
  }

  private renderPlanLimitNoticeBlocks(): void {
    const html = this.renderPlanLimitNotices();
    this.overlay.querySelectorAll<HTMLElement>('[data-plan-limit-notices]').forEach((el) => {
      setTrustedHtml(el, trustedHtml(html, "legacy direct innerHTML migration"));
    });
  }

  private planLimitDimensionLabel(dimension: ApiPlanLimitNotice['dimension']): string {
    switch (dimension) {
      case 'api_daily_requests': return 'Daily API requests';
      case 'api_minute_burst': return 'API burst traffic';
      case 'mcp_daily_calls': return 'Daily MCP usage';
      case 'mcp_minute_burst': return 'MCP burst traffic';
    }
  }

  private planLimitStateLabel(state: ApiPlanLimitNotice['state']): string {
    if (state === 'warning') return 'Nearing plan limit';
    if (state === 'sustained_burst') return 'Burst limit exceeded';
    return 'Plan limit exceeded';
  }

  private renderPlanLimitNotices(): string {
    if (!this.planLimitNoticesError && this.planLimitNotices.length === 0) return '';
    const error = this.planLimitNoticesError
      ? `<div class="api-keys-error api-plan-limit-notices-error" role="alert">${escapeHtml(this.planLimitNoticesError)}</div>`
      : '';
    const nf = new Intl.NumberFormat(getLocale());
    return `
      <div class="api-plan-limit-notices" aria-live="polite">
        ${error}
        ${this.planLimitNotices.map((notice) => {
          const limit = notice.limit == null ? 'unlimited' : nf.format(notice.limit);
          const usage = nf.format(notice.usage);
          const ratio = notice.usageRatio == null ? '' : ` (${Math.round(notice.usageRatio * 100)}%)`;
          const cta = notice.ctaKind === 'contact_support'
            ? 'Contact support'
            : notice.ctaKind === 'billing_portal'
            ? 'Manage billing'
            : notice.ctaKind === 'checkout'
            ? 'Upgrade'
            : '';
          return `
            <div class="api-plan-limit-notice ${escapeHtml(notice.state)}">
              <div class="api-plan-limit-notice-main">
                <div class="api-plan-limit-notice-title">${escapeHtml(this.planLimitStateLabel(notice.state))}</div>
                <div class="api-plan-limit-notice-body">
                  ${escapeHtml(this.planLimitDimensionLabel(notice.dimension))}: ${escapeHtml(usage)} used / ${escapeHtml(limit)} included${escapeHtml(ratio)} in ${escapeHtml(notice.windowKey)}.
                  You can upgrade for more room or reduce traffic to stay on this plan.
                </div>
              </div>
              <div class="api-plan-limit-notice-actions">
                ${notice.ctaKind === 'checkout' ? checkoutConsentHtml(WEB_APP_ORIGIN) : ''}
                ${cta ? `<button class="btn btn-primary api-plan-limit-notice-cta" data-plan-limit-cta="${escapeHtml(notice._id)}">${escapeHtml(cta)}</button>` : ''}
                <button class="btn btn-ghost api-plan-limit-notice-ack" data-plan-limit-ack="${escapeHtml(notice._id)}">Dismiss</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  private async handleAcknowledgePlanLimitNotice(noticeId: string): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request) return;
    try {
      await acknowledgePlanLimitNotice(noticeId);
      if (!this.isAccountRequestCurrent(request)) return;
      this.planLimitNotices = this.planLimitNotices.filter((notice) => notice._id !== noticeId);
      this.renderPlanLimitNoticeBlocks();
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      console.warn('[settings] Failed to acknowledge API plan-limit notice:', err);
      showToast('Could not dismiss this notice. Try again.');
    }
  }

  private handlePlanLimitNoticeCta(noticeId: string): void {
    const notice = this.planLimitNotices.find((item) => item._id === noticeId);
    if (!notice) return;
    if (notice.ctaKind === 'billing_portal') {
      const reservedWin = prereserveBillingPortalTab();
      void openBillingPortal(reservedWin).then((result) => {
        // The portal session exists but no window opened (native handoff
        // refused and the browser fallback was blocked). Saying nothing here
        // reads as a dead click on a paid feature.
        if (result.outcome === 'open-failed') {
          showToast('Could not open the billing portal. Please allow pop-ups and try again.');
          return;
        }
        if (result.outcome === 'no-customer') {
          showToast('Billing portal unavailable. Email support@worldmonitor.app for help.');
        }
      });
      return;
    }
    if (notice.ctaKind === 'checkout') {
      // Never send an active subscriber to a fresh checkout. The upgrade target
      // (api_starter) sits in a DIFFERENT tierGroup than an existing Pro sub, and
      // getCheckoutBlockingSubscription only blocks a same-tierGroup duplicate
      // (#4797) — so startCheckout would STACK a second live subscription and
      // double-charge. Route entitled users to the billing portal instead (same
      // precedent as handleUpgradeClick); its no-customer outcome surfaces the
      // support path for a subscription managed outside Dodo.
      if (isEntitled()) {
        // An individual Pro owner moves to API Starter in place instead.
        if (notice.upgradeTargetPlanKey === 'api_starter' && this.ownsApiStarterSwitchSource()) {
          import('@/services/checkout')
            .then((m) => m.startApiStarterSwitch())
            .then((outcome) => {
              if (outcome === 'not-switchable') showToast(API_SWITCH_UNAVAILABLE_BODY);
            })
            .catch(() => showToast(API_SWITCH_UNAVAILABLE_BODY));
          return;
        }
        const reservedWin = prereserveBillingPortalTab();
        void openBillingPortal(reservedWin).then((result) => {
          // The portal session exists but no window opened (native handoff
          // refused and the browser fallback was blocked). Saying nothing here
          // reads as a dead click on a paid feature.
          if (result.outcome === 'open-failed') {
            showToast('Could not open the billing portal. Please allow pop-ups and try again.');
            return;
          }
          if (result.outcome === 'no-customer') {
            showToast('Billing portal unavailable. Email support@worldmonitor.app for help.');
          }
        });
        return;
      }
      this.close();
      import('@/services/checkout').then(m => import('@/config/products').then((p) => {
        const product = notice.upgradeTargetPlanKey === 'api_starter'
          ? p.DODO_PRODUCTS.API_STARTER_MONTHLY
          : p.DODO_PRODUCTS.PRO_MONTHLY;
        return m.startCheckout(product);
      })).catch(() => {
        void openExternalUrl(`${WEB_APP_ORIGIN}/pro`);
      });
      return;
    }
    if (notice.ctaKind === 'contact_support') {
      window.location.href = `mailto:support@worldmonitor.app?subject=${encodeURIComponent('WorldMonitor API plan limit upgrade')}`;
    }
  }

  // ---------------------------------------------------------------------------
  // API Keys tab
  // ---------------------------------------------------------------------------

  private refreshApiStarterPrice(): void {
    const price = this.overlay.querySelector<HTMLElement>('[data-api-starter-price]');
    if (!price) return;
    const desktopOffer = price.closest('[data-api-starter-offer]');
    if (desktopOffer) {
      price.textContent = 'Review the API Starter price before you confirm.';
    }
    void import('../../shared/product-facts.generated.json').then(({ default: facts }) => {
      // Read after the import so an account change or failed refresh wins.
      let period: 'monthly' | 'annual' = 'monthly';
      if (desktopOffer) {
        const userId = getAuthState().user?.id;
        if (!userId || !hasSubscriptionSnapshotForUser(userId)) return;
        const sub = getSubscription();
        if (sub && !sub.apiStarterOfferPeriod) return;
        period = sub?.apiStarterOfferPeriod ?? 'monthly';
      }
      const annual = period === 'annual';
      const key = annual ? 'api_starter_annual' : 'api_starter';
      const plan = facts.plans.find(p => p.planKey === key && p.currentForCheckout && p.billingPeriod === period);
      if (!plan?.price) return;
      const amount = new Intl.NumberFormat(getLocale(), {
        style: 'currency', currency: plan.priceCurrency, currencyDisplay: 'code',
      }).format(plan.price);
      price.textContent = `API Starter costs ${amount} per ${annual ? 'year' : 'month'}.`;
    }).catch(() => { /* Keep the disclosure if the catalog cannot load. */ });
  }

  private attachApiKeysHandlers(): void {
    // Enter to submit (only exists when entitled user sees full UI)
    const apiKeyInput = this.overlay.querySelector<HTMLInputElement>('[data-api-keys-host] .api-keys-name-input');
    if (apiKeyInput) {
      apiKeyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !isImeEnter(e)) void this.handleCreateApiKey();
      });
    }

    this.refreshApiStarterPrice();

    // Gate CTA click (sign-in for anonymous, API Starter checkout otherwise).
    // The free prompt's "Upgrade to Pro" uses the delegated .upgrade-pro-cta.
    this.overlay.querySelectorAll<HTMLElement>('.api-keys-gate-btn').forEach((gateBtn) => {
      gateBtn.addEventListener('click', () => {
        if (!getAuthState().user) {
          this.close();
          import('@/services/clerk').then(m => m.openSignIn()).catch(() => {});
        } else {
          this.close();
          import('@/services/checkout').then(m => import('@/config/products').then(p => m.startCheckout(p.DODO_PRODUCTS.API_STARTER_MONTHLY))).catch(() => {
            void openExternalUrl(`${WEB_APP_ORIGIN}/pro`);
          });
        }
      });
    });
  }

  /**
   * Which key section the API Keys tab shows (plan 2026-10-25-001, U5).
   * `apiAccess` wins, so API-plan owners keep the existing section. Pro and
   * Pro Business get desktop keys; that branch also catches a downgraded API
   * customer, whose generic keys now work at desktop scope.
   */
  private keysMode(): 'signed-out' | 'api' | 'desktop' | 'upgrade' {
    if (!getAuthState().user) return 'signed-out';
    if (hasFeature('apiAccess')) return 'api';
    if (hasDesktopKeyAccess(getEntitlementState(), Date.now())) return 'desktop';
    return 'upgrade';
  }

  private canManageKeys(): boolean {
    const mode = this.keysMode();
    return mode === 'api' || mode === 'desktop';
  }

  /** Connected-client list, quota and revoke: signed-in accounts with mcpAccess. */
  private canManageMcpClients(): boolean {
    return getAuthState().user !== null && hasFeature('mcpAccess');
  }

  private desktopKeyLimit(): number {
    return getEntitlementState()?.features.maxDesktopKeys ?? 0;
  }

  /**
   * In desktop mode every active key counts toward `maxDesktopKeys`: desktop
   * keys, plus a downgraded owner's generic keys (convex/apiKeys.ts
   * createDesktopKey counts the same set).
   */
  private activeDesktopKeyCount(): number {
    return this.apiKeys.filter(k => !k.revokedAt).length;
  }

  private sharedKeyCreateErrorMessage(raw: string): string | null {
    if (raw === 'service_unavailable') {
      return 'Key creation is temporarily unavailable. Wait a few seconds and try again — if you use a VPN or proxy, switching routes can also help.';
    }
    if (raw === 'unauthenticated') {
      return 'Your session expired. Refresh the page or sign in again, then try creating the key again.';
    }
    if (raw === 'Too many requests') {
      return 'Too many key creation attempts. Wait a few minutes and try again.';
    }
    if (raw.includes('ACCOUNT_DELETION_IN_PROGRESS')) {
      return 'Keys cannot be created while account deletion is in progress.';
    }
    return null;
  }

  private apiKeyErrorMessage(err: unknown): string {
    const raw = err instanceof Error ? err.message : '';
    const shared = this.sharedKeyCreateErrorMessage(raw);
    if (shared) return shared;
    if (raw.includes('KEY_LIMIT_REACHED')) {
      return 'Maximum of 5 active keys reached. Revoke an existing key first.';
    }
    if (raw.includes('API_ACCESS_REQUIRED')) {
      return 'API keys require an API access subscription (API Starter or higher).';
    }
    return raw || 'Failed to create key';
  }

  private desktopKeyErrorMessage(err: unknown): string {
    const data = (err as { data?: unknown } | null)?.data;
    const raw = typeof data === 'string' ? data : err instanceof Error ? err.message : '';
    const limit = this.desktopKeyLimit();
    if (raw.includes('DESKTOP_KEY_LIMIT_REACHED')) {
      return `Your plan allows ${limit} desktop keys. Revoke one to create another.`;
    }
    if (raw.includes('DESKTOP_KEYS_DISABLED')) {
      return "Desktop keys aren't available yet. Try again later.";
    }
    if (raw.includes('DESKTOP_KEY_ACCESS_REQUIRED')) {
      return 'Desktop keys need an active Pro or Pro Business plan.';
    }
    if (raw.includes('INVALID_API_KEY_SCOPES')) {
      return 'Desktop keys cannot have API scopes.';
    }
    const shared = this.sharedKeyCreateErrorMessage(raw);
    if (shared) return shared;
    return raw || 'Failed to create desktop key';
  }

  // ── Self-hosted install: this browser's desktop key (plan 2026-11-04-001, U6)

  /** Empty unless this page is served by a self-hosted install. */
  private renderSelfHostKeySection(): string {
    const display = selfHostKeyDisplay(getSelfHostKeySnapshot());
    if (!display) return '';
    const { state, staleNote } = display;
    const label = escapeHtml(t(`preferences.selfHostKey.state.${state}`));
    const detail = state === 'disabled'
      ? t('preferences.selfHostKey.disabled')
      : t(`preferences.selfHostKey.detail.${state}`);
    const status = `
      <div class="selfhost-key-status" data-selfhost-key-status data-state="${state}" role="status" aria-live="polite">
        <span class="api-keys-item-kind-badge selfhost-key-badge" data-tone="${SELF_HOST_KEY_TONE[state]}">${label}</span>
        <span class="selfhost-key-detail">${escapeHtml(detail)}${staleNote ? ` ${escapeHtml(t('preferences.selfHostKey.staleNote'))}` : ''}</span>
      </div>`;
    const intro = `
      <p class="api-keys-desc selfhost-key-desc">${escapeHtml(t('preferences.selfHostKey.description'))}</p>
      <p class="api-keys-desc selfhost-key-desc">${escapeHtml(t('preferences.selfHostKey.relay'))} ${escapeHtml(t('preferences.selfHostKey.trust'))}</p>`;
    if (state === 'disabled') {
      return `
      <details class="wm-pref-group selfhost-key-section" open data-selfhost-key-section>
        <summary>${escapeHtml(t('preferences.selfHostKey.heading'))}</summary>
        <div class="wm-pref-group-content">${status}</div>
      </details>`;
    }
    const busy = this.selfHostKeyBusy;
    const insecure = typeof window !== 'undefined' && window.isSecureContext === false;
    const message = this.selfHostKeyMessage;
    return `
      <details class="wm-pref-group selfhost-key-section" open data-selfhost-key-section>
        <summary>${escapeHtml(t('preferences.selfHostKey.heading'))}</summary>
        <div class="wm-pref-group-content">
          ${intro}
          ${status}
          ${insecure ? `<p class="ai-flow-toggle-warn selfhost-key-warn" data-selfhost-key-insecure>${escapeHtml(t('preferences.selfHostKey.insecure'))}</p>` : ''}
          <div class="api-keys-create-form selfhost-key-form">
            <input type="password" class="api-keys-name-input selfhost-key-input" data-selfhost-key-input
              aria-label="${escapeHtml(t('preferences.selfHostKey.inputLabel'))}"
              placeholder="${escapeHtml(t('preferences.selfHostKey.placeholder'))}"
              autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="200"
              ${this.selfHostKeyRejected ? 'aria-invalid="true"' : ''}
              ${busy ? 'disabled' : ''} />
            <button type="button" class="btn btn-primary" data-selfhost-key-save ${busy ? 'disabled' : ''}>${escapeHtml(t(busy === 'save' ? 'preferences.selfHostKey.saving' : 'preferences.selfHostKey.save'))}</button>
            ${state !== 'none' ? `<button type="button" class="btn btn-secondary" data-selfhost-key-remove ${busy ? 'disabled' : ''}>${escapeHtml(t(busy === 'remove' ? 'preferences.selfHostKey.removing' : 'preferences.selfHostKey.remove'))}</button>` : ''}
          </div>
          <div class="api-keys-error selfhost-key-message" data-selfhost-key-message role="alert"${message ? '' : ' hidden'}>${escapeHtml(message)}</div>
        </div>
      </details>`;
  }

  /**
   * Re-render the section in place, keeping a half-typed key, its focus and
   * whether the section was collapsed. A poll that changes nothing is a no-op.
   */
  private refreshSelfHostKeySection(): void {
    const host = this.overlay.querySelector<HTMLElement>('[data-selfhost-key-host]');
    if (!host) return;
    const html = this.renderSelfHostKeySection();
    if (html === this.selfHostKeyRenderedHtml && host.firstElementChild) return;
    const previous = host.querySelector<HTMLInputElement>('[data-selfhost-key-input]');
    const value = previous?.value ?? '';
    const focused = previous !== null && document.activeElement === previous;
    const wasOpen = host.querySelector<HTMLDetailsElement>('[data-selfhost-key-section]')?.open;
    setTrustedHtml(host, trustedHtml(html, 'self-host key section; every interpolated value escaped'));
    this.selfHostKeyRenderedHtml = html;
    const section = host.querySelector<HTMLDetailsElement>('[data-selfhost-key-section]');
    if (section && wasOpen !== undefined) section.open = wasOpen;
    const next = host.querySelector<HTMLInputElement>('[data-selfhost-key-input]');
    if (next) {
      next.value = value;
      if (focused && !next.disabled) next.focus();
    }
  }

  private attachSelfHostKeyHandlers(): void {
    const host = this.overlay.querySelector<HTMLElement>('[data-selfhost-key-host]');
    if (!host) return;
    host.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;
      if (target.closest('[data-selfhost-key-save]')) void this.saveSelfHostKeyFromForm();
      else if (target.closest('[data-selfhost-key-remove]')) void this.removeSelfHostKeyFromForm();
    });
    host.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.target as HTMLElement).matches('[data-selfhost-key-input]')) {
        e.preventDefault();
        if (isImeEnter(e)) return;
        void this.saveSelfHostKeyFromForm();
      }
    });
  }

  private selfHostKeyInput(): HTMLInputElement | null {
    return this.overlay.querySelector<HTMLInputElement>('[data-selfhost-key-host] [data-selfhost-key-input]');
  }

  private selfHostKeyWriteMessage(result: SelfHostKeyWriteResult, failedKey: string): string {
    if (result.kind === 'rate_limited') {
      return result.retryAfterSeconds
        ? t('preferences.selfHostKey.rateLimited', { seconds: result.retryAfterSeconds })
        : t('preferences.selfHostKey.rateLimitedSoon');
    }
    return result.kind === 'failed' ? t(failedKey) : '';
  }

  private async saveSelfHostKeyFromForm(): Promise<void> {
    if (this.selfHostKeyBusy) return;
    const key = this.selfHostKeyInput()?.value.trim() ?? '';
    if (!key) {
      this.selfHostKeyMessage = t('preferences.selfHostKey.empty');
      this.refreshSelfHostKeySection();
      this.selfHostKeyInput()?.focus();
      return;
    }
    // The cookie is only as private as the connection carrying it (KTD2).
    if (window.isSecureContext === false) {
      const send = await confirmDialog({
        message: t('preferences.selfHostKey.insecureConfirm'),
        confirmLabel: t('preferences.selfHostKey.insecureConfirmButton'),
      });
      if (!send) {
        this.selfHostKeyInput()?.focus();
        return;
      }
    }
    this.selfHostKeyBusy = 'save';
    this.selfHostKeyMessage = '';
    this.selfHostKeyRejected = false;
    this.refreshSelfHostKeySection();
    let result: SelfHostKeyWriteResult;
    try {
      result = await saveSelfHostKey(key);
    } finally {
      this.selfHostKeyBusy = null;
    }
    const accepted = result.kind === 'verdict' && result.verdict.status === 'active';
    this.selfHostKeyRejected = result.kind === 'verdict' && !accepted && result.verdict.status !== 'unavailable';
    this.selfHostKeyMessage = this.selfHostKeyWriteMessage(result, 'preferences.selfHostKey.saveFailed');
    this.refreshSelfHostKeySection();
    const input = this.selfHostKeyInput();
    if (!input) return;
    if (accepted) {
      input.value = '';
    } else {
      // Keep the key so it can be corrected.
      input.focus();
    }
  }

  private async removeSelfHostKeyFromForm(): Promise<void> {
    if (this.selfHostKeyBusy) return;
    this.selfHostKeyBusy = 'remove';
    this.selfHostKeyMessage = '';
    this.selfHostKeyRejected = false;
    this.refreshSelfHostKeySection();
    let result: SelfHostKeyWriteResult;
    try {
      result = await removeSelfHostKey();
    } finally {
      this.selfHostKeyBusy = null;
    }
    this.selfHostKeyMessage = this.selfHostKeyWriteMessage(result, 'preferences.selfHostKey.removeFailed');
    this.refreshSelfHostKeySection();
  }

  private renderDesktopKeysContent(): string {
    return `
      <div class="api-keys-section desktop-keys-section">
        <div class="api-keys-header">
          <p class="api-keys-desc"><strong>Desktop keys</strong> unlock Pro in your desktop app and on self-hosted dashboards. On a shared install, each person enters their own key. An API plan is for calling the API directly. Keys are shown once on creation.</p>
        </div>
        <div class="desktop-keys-count" data-desktop-keys-count aria-live="polite"></div>
        <div class="api-keys-create-form">
          <input type="text" class="api-keys-name-input" placeholder="Key name (e.g. my-laptop)" aria-label="Desktop key name" maxlength="64" />
          <button class="btn btn-primary api-keys-create-btn">Create desktop key</button>
        </div>
        <div class="api-keys-created-banner" id="usApiKeysBanner" style="display:none;"></div>
        <div class="api-keys-error" id="usApiKeysError" style="display:none;"></div>
        <div class="api-keys-list" id="usApiKeysList">
          <div class="api-keys-loading">Loading...</div>
        </div>
        <div class="api-starter-offer" data-api-starter-offer>
          <p class="api-keys-desc">Need the REST API, SDKs or webhooks for your organization's internal tools? API Starter adds them to your dashboard. Customer-facing products need API Business.</p>
          <p class="api-keys-desc"><strong data-api-starter-price>Review the API Starter price before you confirm.</strong> Taxes and credits may change the amount due today.</p>
          ${checkoutConsentHtml(WEB_APP_ORIGIN)}
          <button class="btn btn-secondary api-keys-gate-btn">Upgrade to API Starter</button>
        </div>
      </div>`;
  }

  /**
   * Shows the used/limit count and holds create closed at the cap. Called after
   * every list render and after a create settles, so a finished create cannot
   * re-enable the button past the limit.
   */
  private syncDesktopKeyLimit(): void {
    if (this.keysMode() !== 'desktop') return;
    const countEl = this.overlay.querySelector<HTMLElement>('[data-desktop-keys-count]');
    const input = this.overlay.querySelector<HTMLInputElement>('[data-api-keys-host] .api-keys-name-input');
    const btn = this.overlay.querySelector<HTMLButtonElement>('.api-keys-create-btn');
    if (!countEl) return;
    if (this.apiKeysLoading && this.apiKeys.length === 0) {
      countEl.textContent = '';
      return;
    }
    const used = this.activeDesktopKeyCount();
    const limit = this.desktopKeyLimit();
    const atLimit = used >= limit;
    const over = used - limit;
    const note = over > 0
      ? ` Your plan allows ${limit} desktop keys, and keys over the limit don't work. Revoke ${over} key${over === 1 ? '' : 's'} to get back within it.`
      : atLimit
      ? ` Your plan allows ${limit} desktop keys. Revoke one to create another.`
      : '';
    countEl.textContent = `${used} of ${limit} desktop keys in use.${note}`;
    countEl.classList.toggle('at-limit', atLimit);
    if (input) input.disabled = atLimit;
    if (btn && btn.textContent !== 'Creating...') btn.disabled = atLimit;
  }

  private renderApiKeysContent(): string {
    const authState = getAuthState();

    if (!authState.user) {
      const lockIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>`;
      return `
        <div class="panel-locked-state settings-access-gate">
          <div class="panel-locked-icon" aria-hidden="true">${lockIcon}</div>
          <h3>API and desktop keys</h3>
          <p class="panel-locked-desc">Connect your own tools to World Monitor data, or activate Pro in the desktop app.</p>
          <p class="panel-locked-desc">Sign in to see the keys available with your plan.</p>
          <button class="panel-locked-cta api-keys-gate-btn" data-dashboard-interaction="signin">Sign In</button>
        </div>`;
    }

    const mode = this.keysMode();
    if (mode === 'desktop') return this.renderDesktopKeysContent();

    if (mode === 'upgrade') {
      const upgradeIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="16 12 12 8 8 12"/><line x1="12" y1="16" x2="12" y2="8"/></svg>`;
      return `
        <div class="panel-locked-state settings-access-gate">
          <div class="panel-locked-icon" aria-hidden="true">${upgradeIcon}</div>
          <h3>Choose the access you need</h3>
          <div class="panel-locked-desc">Desktop keys come with Pro. Use one to get your Pro data in your own desktop app.</div>
          <button class="panel-locked-cta upgrade-pro-cta" data-dashboard-interaction="upgrade">Upgrade to Pro</button>
          <div class="panel-locked-desc">Need the REST API, SDKs or webhooks for your organization's internal tools? API Starter adds them to the full Pro dashboard. Customer-facing products need API Business.</div>
          <div class="panel-locked-desc"><strong data-api-starter-price>See the API Starter price at checkout.</strong> Renews monthly. Checkout shows the final currency and tax.</div>
          ${checkoutConsentHtml(WEB_APP_ORIGIN)}
          <button class="panel-locked-cta api-keys-gate-btn" data-dashboard-interaction="upgrade">Upgrade to API Starter</button>
        </div>`;
    }

    return `
      <div class="api-keys-section">
        <div data-plan-limit-notices>${this.renderPlanLimitNotices()}</div>
        <div class="api-keys-header">
          <p class="api-keys-desc">Create API keys to access WorldMonitor data programmatically. Keys are shown once on creation — store them securely.</p>
        </div>
        <div class="api-keys-create-form">
          <input type="text" class="api-keys-name-input" placeholder="Key name (e.g. my-app)" aria-label="API key name" maxlength="64" />
          <button class="btn btn-primary api-keys-create-btn">Create Key</button>
        </div>
        <div class="api-keys-created-banner" id="usApiKeysBanner" style="display:none;"></div>
        <div class="api-keys-error" id="usApiKeysError" style="display:none;"></div>
        <div class="api-keys-list" id="usApiKeysList">
          <div class="api-keys-loading">Loading...</div>
        </div>
      </div>`;
  }

  private async loadApiKeys(): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request || this.apiKeysLoading) return;
    this.apiKeysLoading = true;
    this.apiKeysError = '';
    this.renderApiKeysList();

    try {
      const keys = await listApiKeys();
      if (!this.isAccountRequestCurrent(request)) return;
      this.apiKeys = keys;
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      this.apiKeysError = err instanceof Error ? err.message : 'Failed to load keys';
    } finally {
      if (this.isAccountRequestCurrent(request)) {
        this.apiKeysLoading = false;
        this.renderApiKeysList();
      }
    }
  }

  private async handleCreateApiKey(): Promise<void> {
    const input = this.overlay.querySelector<HTMLInputElement>('[data-api-keys-host] .api-keys-name-input');
    const btn = this.overlay.querySelector<HTMLButtonElement>('.api-keys-create-btn');
    const name = input?.value.trim();
    if (!name || !input || !btn) return;
    const request = this.captureAccountRequest();
    if (!request) return;

    const desktop = this.keysMode() === 'desktop';
    const idleLabel = desktop ? 'Create desktop key' : 'Create Key';
    btn.disabled = true;
    btn.textContent = 'Creating...';
    this.apiKeysError = '';
    this.newlyCreatedKey = null;
    this.hideBanner();

    try {
      const result = desktop ? await createApiKey(name, 'desktop') : await createApiKey(name);
      if (!this.isAccountRequestCurrent(request)) return;
      trackApiAction('key-created');
      this.newlyCreatedKey = result.key;
      input.value = '';
      this.showCreatedBanner(result.key, desktop);
      await this.loadApiKeys();
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      // Desktop codes first: DESKTOP_KEY_LIMIT_REACHED contains KEY_LIMIT_REACHED.
      this.apiKeysError = desktop
        ? this.desktopKeyErrorMessage(err)
        : this.apiKeyErrorMessage(err);
      this.renderApiKeysError();
    } finally {
      if (this.isAccountRequestCurrent(request)) {
        btn.disabled = false;
        btn.textContent = idleLabel;
        this.syncDesktopKeyLimit();
      }
    }
  }

  private async handleRevokeApiKey(keyId: string): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request) return;
    const keyInfo = this.apiKeys.find(k => k.id === keyId);
    const keyName = keyInfo?.name ?? 'this key';
    const consequence = this.keysMode() === 'desktop'
      ? 'Any desktop app using this key will stop getting Pro data.'
      : 'Any applications using this key will stop working.';
    if (!confirm(`Revoke "${keyName}"? This cannot be undone. ${consequence}`)) return;

    try {
      await revokeApiKey(keyId);
      if (!this.isAccountRequestCurrent(request)) return;
      trackApiAction('key-revoked');
      await this.loadApiKeys();
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      this.apiKeysError = err instanceof Error ? err.message : 'Failed to revoke key';
      this.renderApiKeysError();
    }
  }

  private showCreatedBanner(key: string, desktop = false): void {
    const banner = this.overlay.querySelector<HTMLElement>('#usApiKeysBanner');
    if (!banner) return;

    banner.style.display = 'block';
    setTrustedHtml(banner, trustedHtml(`
      <div class="api-keys-banner-title">${desktop ? 'Desktop key' : 'Key'} created — copy it now, it won't be shown again</div>
      ${desktop ? '<div class="api-keys-desc">Paste it into the desktop app under Settings → Desktop key.</div>' : ''}
      <div class="api-keys-banner-key">
        <code class="api-keys-key-value">${escapeHtml(key)}</code>
        <button class="btn btn-secondary api-keys-copy-btn">Copy</button>
      </div>
    `, "legacy direct innerHTML migration"));
  }

  private hideBanner(): void {
    const banner = this.overlay.querySelector<HTMLElement>('#usApiKeysBanner');
    if (banner) {
      banner.style.display = 'none';
      setTrustedHtml(banner, trustedHtml('', "legacy direct innerHTML migration"));
    }
  }

  private renderApiKeysError(): void {
    const el = this.overlay.querySelector<HTMLElement>('#usApiKeysError');
    if (!el) return;
    if (this.apiKeysError) {
      el.style.display = 'block';
      el.textContent = this.apiKeysError;
    } else {
      el.style.display = 'none';
      el.textContent = '';
    }
  }

  private renderApiKeysList(): void {
    const container = this.overlay.querySelector('#usApiKeysList');
    if (!container) return;

    const desktopMode = this.keysMode() === 'desktop';

    if (this.apiKeysLoading && this.apiKeys.length === 0) {
      setTrustedHtml(container, trustedHtml('<div class="api-keys-loading">Loading...</div>', "legacy direct innerHTML migration"));
      this.syncDesktopKeyLimit();
      return;
    }

    this.renderApiKeysError();
    this.syncDesktopKeyLimit();

    const active = this.apiKeys.filter(k => !k.revokedAt);
    const revoked = this.apiKeys.filter(k => k.revokedAt);

    if (active.length === 0 && revoked.length === 0) {
      const empty = desktopMode
        ? 'No desktop keys yet. Create one above to use in your desktop app.'
        : 'No API keys yet. Create one above to get started.';
      setTrustedHtml(container, trustedHtml(`<div class="api-keys-empty">${empty}</div>`, "legacy direct innerHTML migration"));
      return;
    }

    // Desktop mode: a generic key here belongs to a downgraded API customer and
    // now works at desktop scope only. API mode: a desktop key here belongs to
    // an owner who upgraded from Pro and keeps desktop scope (R8).
    const kindBadge = (k: ApiKeyInfo): string => {
      if (desktopMode && k.keyKind !== 'desktop') {
        return '<span class="api-keys-item-kind-badge" title="Created as an API key. On your current plan it works as a desktop key.">Desktop access</span>';
      }
      if (!desktopMode && k.keyKind === 'desktop') {
        return '<span class="api-keys-item-kind-badge" title="Works in your desktop app only, not for API access.">Desktop key</span>';
      }
      return '';
    };

    const formatDate = (ts: number) => new Date(ts).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' });

    const renderKey = (k: ApiKeyInfo) => {
      const isRevoked = !!k.revokedAt;
      return `
        <div class="api-keys-item${isRevoked ? ' revoked' : ''}">
          <div class="api-keys-item-main">
            <span class="api-keys-item-name">${escapeHtml(k.name)}</span>
            <code class="api-keys-item-prefix">${escapeHtml(k.keyPrefix)}${'*'.repeat(8)}</code>
            ${isRevoked ? '' : kindBadge(k)}
          </div>
          <div class="api-keys-item-meta">
            <span>Created ${formatDate(k.createdAt)}</span>
            ${k.lastUsedAt ? `<span>Last used ${formatDate(k.lastUsedAt)}</span>` : ''}
            ${isRevoked ? `<span class="api-keys-item-revoked-badge">Revoked ${formatDate(k.revokedAt!)}</span>` : ''}
          </div>
          ${!isRevoked ? `<button class="btn btn-ghost api-keys-revoke-btn" data-key-id="${escapeHtml(k.id)}">Revoke</button>` : ''}
        </div>
      `;
    };

    setTrustedHtml(container, trustedHtml(active.map(renderKey).join('')
      + (revoked.length > 0 ? `<div class="api-keys-revoked-section"><div class="api-keys-revoked-label">Revoked</div>${revoked.map(renderKey).join('')}</div>` : ''), "legacy direct innerHTML migration"));
  }

  // ---------------------------------------------------------------------------
  // Embeds tab — partner-embed keys (`wme_…`)
  //
  // Gated on `embedAccess`, never `apiAccess`: both Pro tiers sell embedding
  // without REST access, and the API Keys tab above would hide embed keys from
  // exactly the customers this feature exists for. Same split, same reason as
  // the MCP Clients tab below.
  //
  // A separate tab rather than a second list inside API Keys, because the two
  // credentials have opposite handling rules and must never read as
  // interchangeable: an embed key is MEANT to be published in the partner's
  // page HTML; a `wm_` key there hands over the account's whole REST allowance.
  // ---------------------------------------------------------------------------

  private attachEmbedKeysHandlers(): void {
    const input = this.overlay.querySelector<HTMLInputElement>('.embed-keys-name-input');
    if (!input) return;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !isImeEnter(e)) void this.handleCreateEmbedKey();
    });
  }

  private renderEmbedKeysContent(): string {
    const authState = getAuthState();

    if (!authState.user) {
      const lockIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>`;
      return `
        <div class="panel-locked-state">
          <div class="panel-locked-icon">${lockIcon}</div>
          <div class="panel-locked-desc">Sign in to manage embed keys</div>
        </div>`;
    }

    if (!hasEmbedAccessForAccount(authState.user?.role)) {
      // Defensive — the tab is hidden entirely without embedAccess, so this
      // only shows if the subscription lapsed while the modal was open.
      const upgradeIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="16 12 12 8 8 12"/><line x1="12" y1="16" x2="12" y2="8"/></svg>`;
      return `
        <div class="panel-locked-state">
          <div class="panel-locked-icon">${upgradeIcon}</div>
          <div class="panel-locked-desc">Put World Monitor panels on your own site with a scoped embed key.</div>
        </div>`;
    }

    return `
      <div class="embed-keys-section">
        <div class="embed-keys-header">
          <p class="embed-keys-desc">Embed keys authorise World Monitor panels on your site and nothing else, and each one is shown once at creation. Paste it into the <code>data-key</code> attribute of the <a class="embed-keys-docs-link" ${LEGAL_LINK_ATTR} href="${escapeHtml(`${WEB_APP_ORIGIN}/docs/embed-live-map`)}" target="_blank" rel="noopener noreferrer">embed loader</a>.</p>
        </div>
        <div class="embed-keys-note">
          <strong>These are meant to be public.</strong> An embed key sits in your page's HTML where anyone can read it — that is the point, and it is why it exists as its own credential. Never put an API key (<code>wm_…</code>) there instead: that one carries your whole REST allowance. New reads with a revoked key are denied within about a minute. Already rendered paid-only panels remain visible until reload. A live map already showing its paid tier holds a session grant for up to 30 more minutes, then drops to the free tier.
        </div>
        <div class="embed-keys-create-form">
          <input type="text" class="embed-keys-name-input" placeholder="Key name (e.g. marketing-site)" aria-label="Embed key name" maxlength="64" />
          <textarea class="embed-keys-origins-input" rows="2" placeholder="Allowed websites, e.g. https://www.example.com" aria-label="Websites allowed to use this embed key" aria-describedby="usEmbedKeysOriginsHint" maxlength="1000" autocomplete="off" spellcheck="false"></textarea>
          <button class="btn btn-primary embed-keys-create-btn" ${this.embedKeyCreating ? 'disabled' : ''}>${this.embedKeyCreating ? 'Creating...' : 'Create Embed Key'}</button>
        </div>
        <p class="embed-keys-origins-hint" id="usEmbedKeysOriginsHint">List the websites that will show your embed, one per line or separated by commas. Paid panels then load only on those sites. Leave it blank to allow any website. You cannot edit the list later; create a new key and revoke the old one.</p>
        <div class="embed-keys-created-banner" id="usEmbedKeysBanner" style="display:none;"></div>
        <div class="embed-keys-error" id="usEmbedKeysError" style="display:none;"></div>
        <div class="embed-keys-list" id="usEmbedKeysList">
          <div class="embed-keys-loading">Loading...</div>
        </div>
      </div>`;
  }

  private async loadEmbedKeys(): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request || this.embedKeysLoading) return;
    this.embedKeysLoading = true;
    this.embedKeysError = '';
    this.renderEmbedKeysList();

    try {
      const keys = await listEmbedKeys();
      if (!this.isAccountRequestCurrent(request)) return;
      this.embedKeys = keys;
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      this.embedKeysError = err instanceof Error ? err.message : 'Failed to load embed keys';
    } finally {
      if (this.isAccountRequestCurrent(request)) {
        this.embedKeysLoading = false;
        this.renderEmbedKeysList();
      }
    }
  }

  private async handleCreateEmbedKey(): Promise<void> {
    if (this.embedKeyCreating) return;
    const input = this.overlay.querySelector<HTMLInputElement>('.embed-keys-name-input');
    const btn = this.overlay.querySelector<HTMLButtonElement>('.embed-keys-create-btn');
    const name = input?.value.trim();
    if (!name || !input || !btn) return;
    let allowedOrigins: string[];
    try {
      allowedOrigins = parseEmbedAllowedOrigins(
        this.overlay.querySelector<HTMLTextAreaElement>('.embed-keys-origins-input')?.value ?? '',
      );
    } catch (err) {
      this.embedKeysError = err instanceof Error ? err.message : 'Check the allowed websites.';
      this.renderEmbedKeysError();
      return;
    }
    const request = this.captureAccountRequest();
    if (!request) return;

    this.embedKeyCreating = true;
    btn.disabled = true;
    btn.textContent = 'Creating...';
    this.embedKeysError = '';
    this.newlyCreatedEmbedKey = null;
    this.hideEmbedKeysBanner();

    try {
      const result = await createEmbedKey(name, allowedOrigins);
      if (!this.isAccountRequestCurrent(request)) return;
      this.newlyCreatedEmbedKey = result.key;
      for (const field of this.overlay.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.embed-keys-name-input, .embed-keys-origins-input')) {
        field.value = '';
      }
      this.showEmbedKeysCreatedBanner(result.key);
      await this.loadEmbedKeys();
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      const msg = err instanceof Error ? err.message : 'Failed to create embed key';
      this.embedKeysError = msg.includes('KEY_LIMIT_REACHED')
        ? 'Maximum of 5 active embed keys reached. Revoke an existing key first.'
        : msg.includes('EMBED_ACCESS_REQUIRED')
        ? 'Embed keys require an active paid plan.'
        : msg.includes('INVALID_ORIGIN')
        ? 'Enter each allowed website as https://example.com.'
        : msg.includes('TOO_MANY_ORIGINS')
        ? 'An embed key can list at most 10 websites.'
        : msg;
      this.renderEmbedKeysError();
    } finally {
      if (this.isAccountRequestCurrent(request)) {
        this.embedKeyCreating = false;
        const currentBtn = this.overlay.querySelector<HTMLButtonElement>('.embed-keys-create-btn');
        if (currentBtn) {
          currentBtn.disabled = false;
          currentBtn.textContent = 'Create Embed Key';
        }
      }
    }
  }

  private async handleRevokeEmbedKey(keyId: string): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request) return;
    const keyInfo = this.embedKeys.find(k => k.id === keyId);
    const keyName = keyInfo?.name ?? 'this key';
    if (!confirm(`Revoke "${keyName}"? This cannot be undone. New reads with this key will be denied within about a minute. Already rendered paid-only panels remain visible until reload. A live map can retain its paid tier for up to 30 more minutes.`)) return;

    try {
      await revokeEmbedKey(keyId);
      if (!this.isAccountRequestCurrent(request)) return;
      await this.loadEmbedKeys();
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      this.embedKeysError = err instanceof Error ? err.message : 'Failed to revoke embed key';
      this.renderEmbedKeysError();
    }
  }

  private showEmbedKeysCreatedBanner(key: string): void {
    const banner = this.overlay.querySelector<HTMLElement>('#usEmbedKeysBanner');
    if (!banner) return;

    banner.style.display = 'block';
    setTrustedHtml(banner, trustedHtml(`
      <div class="embed-keys-banner-title">Embed key created — copy it now, it won't be shown again</div>
      <div class="embed-keys-banner-key">
        <code class="embed-keys-key-value">${escapeHtml(key)}</code>
        <button class="btn btn-secondary embed-keys-copy-btn">Copy</button>
      </div>
    `, "legacy direct innerHTML migration"));
  }

  private hideEmbedKeysBanner(): void {
    const banner = this.overlay.querySelector<HTMLElement>('#usEmbedKeysBanner');
    if (banner) {
      banner.style.display = 'none';
      setTrustedHtml(banner, trustedHtml('', "legacy direct innerHTML migration"));
    }
  }

  private renderEmbedKeysError(): void {
    const el = this.overlay.querySelector<HTMLElement>('#usEmbedKeysError');
    if (!el) return;
    if (this.embedKeysError) {
      el.style.display = 'block';
      el.textContent = this.embedKeysError;
    } else {
      el.style.display = 'none';
      el.textContent = '';
    }
  }

  private renderEmbedKeysList(): void {
    const container = this.overlay.querySelector('#usEmbedKeysList');
    if (!container) return;

    if (this.embedKeysLoading && this.embedKeys.length === 0) {
      setTrustedHtml(container, trustedHtml('<div class="embed-keys-loading">Loading...</div>', "legacy direct innerHTML migration"));
      return;
    }

    this.renderEmbedKeysError();

    const active = this.embedKeys.filter(k => !k.revokedAt);
    const revoked = this.embedKeys.filter(k => k.revokedAt);

    if (active.length === 0 && revoked.length === 0) {
      setTrustedHtml(container, trustedHtml('<div class="embed-keys-empty">No embed keys yet. Create one above, then paste it into the loader snippet from the Embed button on the map.</div>', "legacy direct innerHTML migration"));
      return;
    }

    const formatDate = (ts: number) => new Date(ts).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' });

    const renderKey = (k: EmbedKeyInfo) => {
      const isRevoked = !!k.revokedAt;
      return `
        <div class="embed-keys-item${isRevoked ? ' revoked' : ''}">
          <div class="embed-keys-item-main">
            <span class="embed-keys-item-name">${escapeHtml(k.name)}</span>
            <code class="embed-keys-item-prefix">${escapeHtml(k.keyPrefix)}${'*'.repeat(8)}</code>
          </div>
          <div class="embed-keys-item-meta">
            <span>Created ${formatDate(k.createdAt)}</span>
            ${k.lastUsedAt ? `<span>Last used ${formatDate(k.lastUsedAt)}</span>` : ''}
            ${isRevoked ? `<span class="embed-keys-item-revoked-badge">Revoked ${formatDate(k.revokedAt!)}</span>` : ''}
          </div>
          ${!isRevoked ? `<button class="btn btn-ghost embed-keys-revoke-btn" data-key-id="${escapeHtml(k.id)}">Revoke</button>` : ''}
          <div class="embed-keys-item-origins">${k.allowedOrigins?.length
            ? `Only on ${k.allowedOrigins.map(escapeHtml).join(', ')}`
            : 'Any website'}</div>
        </div>
      `;
    };

    setTrustedHtml(container, trustedHtml(active.map(renderKey).join('')
      + (revoked.length > 0 ? `<div class="embed-keys-revoked-section"><div class="embed-keys-revoked-label">Revoked</div>${revoked.map(renderKey).join('')}</div>` : ''), "legacy direct innerHTML migration"));
  }

  // ---------------------------------------------------------------------------
  // Connected MCP clients tab (plan 2026-05-10-001 U9)
  //
  // Distinct from the API Keys tab above (gated on `apiAccess`). This tab is
  // gated on `mcpAccess` so Pro users (where `apiAccess === false`) see ONLY
  // this tab. API Starter+ users (`apiAccess && mcpAccess`) see BOTH tabs;
  // they manage independent surfaces (manual API keys vs auto-issued OAuth
  // tokens for Claude Desktop / Cursor / etc).
  // ---------------------------------------------------------------------------

  private renderMcpClientsContent(): string {
    const signedIn = getAuthState().user !== null;
    const manage = this.canManageMcpClients()
      ? `
        <div class="mcp-clients-manage" data-mcp-manage>
          <h3 class="mcp-agents-subtitle">Connected agents</h3>
          <div data-plan-limit-notices>${this.renderPlanLimitNotices()}</div>
          <div class="mcp-clients-quota" id="usMcpQuota" aria-live="polite">${this.renderMcpQuotaText()}</div>
          <div class="mcp-clients-error" id="usMcpClientsError" style="display:none;"></div>
          <div class="mcp-clients-list" id="usMcpClientsList">
            <div class="mcp-clients-loading">Loading...</div>
          </div>
        </div>`
      : `
        <p class="mcp-agents-plan-note">
          ${signedIn
            ? 'Your free account includes source listings and a few cached datasets: up to 5 calls a day, in up to 3 sessions.'
            : 'Your agent asks you to sign in with your World Monitor account. A free account includes a few cached datasets: up to 5 calls a day, in up to 3 sessions.'}
          Pro unlocks every tool.
          <a ${LEGAL_LINK_ATTR} href="${escapeHtml(`${WEB_APP_ORIGIN}/pro`)}" target="_blank" rel="noopener noreferrer">Compare plans</a>
        </p>`;

    return `
      <div class="mcp-clients-section">
        <div class="mcp-clients-header">
          <h3 class="mcp-agents-title">Connect World Monitor to your AI agent</h3>
          <p class="mcp-clients-desc">Pick your assistant and sign in with your World Monitor account. No API key to copy. Each agent gets its own credential you can revoke any time.</p>
        </div>
        <div class="mcp-agents-url">
          <span class="mcp-agents-url-label">Server URL</span>
          <code>${escapeHtml(MCP_SERVER_URL)}</code>
          <button type="button" class="btn btn-secondary mcp-copy-btn" data-copy-value="${escapeHtml(MCP_SERVER_URL)}" data-copy-label="Copy">Copy</button>
        </div>
        <ul class="mcp-agents-list" role="list">
          ${MCP_AGENT_CLIENTS.map((client) => this.renderMcpAgentClient(client)).join('')}
        </ul>
        <p class="mcp-agents-docs">
          Step-by-step guides with screenshots:
          <a ${LEGAL_LINK_ATTR} href="${escapeHtml(`${WEB_APP_ORIGIN}/docs/mcp-quickstart`)}" target="_blank" rel="noopener noreferrer">MCP quickstart</a>
        </p>
        ${manage}
      </div>`;
  }

  private renderMcpAgentClient(client: McpAgentClient): string {
    const id = escapeHtml(client.id);
    const { action } = client;
    let control = '';
    let command = '';
    if (action.kind === 'link') {
      // LEGAL_LINK_ATTR routes the click to the OS browser on desktop, where a
      // target=_blank anchor would open a chrome-less WebView window.
      control = `<a class="btn btn-primary mcp-agent-action" ${LEGAL_LINK_ATTR} data-agent-connect="${id}" href="${escapeHtml(action.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(action.label)}</a>`;
    } else if (action.kind === 'command') {
      command = `
        <div class="mcp-agent-command">
          <code>${escapeHtml(action.command)}</code>
          <button type="button" class="btn btn-secondary mcp-copy-btn" data-agent-connect="${id}" data-copy-value="${escapeHtml(action.command)}" data-copy-label="Copy">Copy</button>
        </div>`;
    } else {
      control = `
        ${action.openHref ? `<a class="btn btn-ghost mcp-agent-action" ${LEGAL_LINK_ATTR} data-agent-connect="${id}" href="${escapeHtml(action.openHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(action.openLabel ?? 'Open')}</a>` : ''}
        <button type="button" class="btn btn-secondary mcp-copy-btn" data-agent-connect="${id}" data-copy-value="${escapeHtml(MCP_SERVER_URL)}" data-copy-label="Copy URL">Copy URL</button>`;
    }
    return `
      <li class="mcp-agent" data-agent-id="${id}">
        <div class="mcp-agent-row">
          <div class="mcp-agent-text">
            <span class="mcp-agent-name">${escapeHtml(client.name)}</span>
            <span class="mcp-agent-hint">${escapeHtml(client.hint)}</span>
          </div>
          ${control ? `<div class="mcp-agent-controls">${control}</div>` : ''}
        </div>
        ${command}
      </li>`;
  }

  private renderMcpQuotaText(): string {
    const q = this.mcpQuota;
    if (q === 'unavailable') {
      return `<span class="mcp-clients-quota-loading">Quota unavailable</span>`;
    }
    if (!q) {
      return `<span class="mcp-clients-quota-loading">Loading quota...</span>`;
    }
    const reset = this.formatQuotaReset(q.resetsAt);
    // `limit: null` = unlimited plan (Enterprise) — there is no denominator to
    // show, so the counter reads "120 / unlimited".
    const limitLabel = q.limit === null ? 'unlimited' : String(q.limit);
    return `<span class="mcp-clients-quota-label">MCP daily quota:</span>
      <strong>${q.used} / ${limitLabel}</strong>
      <span class="mcp-clients-quota-reset">used today, resets ${escapeHtml(reset)}</span>`;
  }

  private formatQuotaReset(iso: string): string {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return 'at next UTC midnight';
    const ms = ts - Date.now();
    if (ms <= 0) return 'momentarily';
    const totalSec = Math.floor(ms / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    if (hrs > 0) return `in ${hrs}h ${mins}m`;
    if (mins > 0) return `in ${mins}m`;
    return 'in under a minute';
  }

  private async loadMcpClients(): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request || this.mcpClientsLoading) return;
    this.mcpClientsLoading = true;
    this.mcpClientsError = '';
    this.renderMcpClientsList();

    try {
      const clients = await listMcpClients();
      if (!this.isAccountRequestCurrent(request)) return;
      this.mcpClients = clients;
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      this.mcpClientsError = err instanceof Error ? err.message : 'Failed to load MCP clients';
    } finally {
      if (this.isAccountRequestCurrent(request)) {
        this.mcpClientsLoading = false;
        this.renderMcpClientsList();
      }
    }

    // Kick a fresh quota fetch alongside the list so the user sees current
    // numbers immediately on tab open (the polling timer takes 30s otherwise).
    if (this.isAccountRequestCurrent(request)) void this.refreshMcpQuota();
  }

  private async refreshMcpQuota(): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request) return;
    try {
      const quota = await fetchMcpQuota();
      if (!this.isAccountRequestCurrent(request)) return;
      this.mcpQuota = quota;
    } catch {
      if (!this.isAccountRequestCurrent(request)) return;
      this.mcpQuota = 'unavailable';
    }
    if (this.isAccountRequestCurrent(request)) this.renderMcpQuotaInPlace();
  }

  private renderMcpQuotaInPlace(): void {
    const el = this.overlay.querySelector<HTMLElement>('#usMcpQuota');
    if (el) setTrustedHtml(el, trustedHtml(this.renderMcpQuotaText(), "legacy direct innerHTML migration"));
  }

  /**
   * Auto-refresh the quota counter every 30s while the tab is visible.
   * Cleared on tab-switch, close(), and destroy() — see stopMcpQuotaPolling.
   */
  private startMcpQuotaPolling(): void {
    if (this.mcpQuotaTimer) return; // idempotent
    this.mcpQuotaTimer = setInterval(() => {
      // Skip silently if the page is no longer visible — can happen if the
      // overlay was hidden via display:none rather than full destroy().
      if (this.nav?.page !== 'mcp-clients') return;
      // AI Agents stays open after a downgrade, with the quota section gone.
      if (!this.canManageMcpClients()) {
        this.stopMcpQuotaPolling();
        return;
      }
      void this.refreshMcpQuota();
    }, 30_000);
  }

  private stopMcpQuotaPolling(): void {
    if (this.mcpQuotaTimer) {
      clearInterval(this.mcpQuotaTimer);
      this.mcpQuotaTimer = null;
    }
  }

  private async handleRevokeMcpClient(tokenId: string): Promise<void> {
    const request = this.captureAccountRequest();
    if (!request) return;
    const client = this.mcpClients.find(c => c.id === tokenId);
    const label = client?.name?.trim() ? `"${client.name}"` : 'this client';
    if (!confirm(`Revoke ${label}? The connected AI client will need to re-authorize before its next request.`)) return;

    try {
      await revokeMcpClient(tokenId);
      if (!this.isAccountRequestCurrent(request)) return;
      // Refresh both list (Convex query result cached locally) and quota
      // (revoke does not change the daily counter, but the user might have
      // crossed the boundary while the modal was open).
      await this.loadMcpClients();
    } catch (err) {
      if (!this.isAccountRequestCurrent(request)) return;
      this.mcpClientsError = err instanceof Error ? err.message : 'Failed to revoke MCP client';
      this.renderMcpClientsError();
    }
  }

  private renderMcpClientsError(): void {
    const el = this.overlay.querySelector<HTMLElement>('#usMcpClientsError');
    if (!el) return;
    if (this.mcpClientsError) {
      el.style.display = 'block';
      el.textContent = this.mcpClientsError;
    } else {
      el.style.display = 'none';
      el.textContent = '';
    }
  }

  private renderMcpClientsList(): void {
    const container = this.overlay.querySelector('#usMcpClientsList');
    if (!container) return;

    if (this.mcpClientsLoading && this.mcpClients.length === 0) {
      setTrustedHtml(container, trustedHtml('<div class="mcp-clients-loading">Loading...</div>', "legacy direct innerHTML migration"));
      return;
    }

    this.renderMcpClientsError();

    const active = this.mcpClients.filter(c => !c.revokedAt);
    const revoked = this.mcpClients.filter(c => c.revokedAt);

    if (active.length === 0 && revoked.length === 0) {
      setTrustedHtml(container, trustedHtml(`
        <div class="mcp-clients-empty">
          <div class="mcp-clients-empty-title">No connected agents yet</div>
          <div class="mcp-clients-empty-desc">Pick an assistant above. It appears here after you sign in from it.</div>
        </div>`, "legacy direct innerHTML migration"));
      return;
    }

    const formatDate = (ts: number) => new Date(ts).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
    const formatRelative = (ts: number): string => {
      const ms = Date.now() - ts;
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return 'just now';
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}m ago`;
      const hrs = Math.floor(min / 60);
      if (hrs < 24) return `${hrs}h ago`;
      return formatDate(ts);
    };

    const renderClient = (c: McpClientInfo) => {
      const isRevoked = !!c.revokedAt;
      const name = c.name?.trim() || 'Connected MCP client';
      const lastUsed = c.lastUsedAt ? formatRelative(c.lastUsedAt) : 'never';
      return `
        <div class="mcp-clients-item${isRevoked ? ' revoked' : ''}">
          <div class="mcp-clients-item-main">
            <span class="mcp-clients-item-name">${escapeHtml(name)}</span>
          </div>
          <div class="mcp-clients-item-meta">
            <span>Connected ${formatDate(c.createdAt)}</span>
            <span>Last used ${escapeHtml(lastUsed)}</span>
            ${isRevoked ? `<span class="mcp-clients-item-revoked-badge">Revoked ${formatDate(c.revokedAt!)}</span>` : ''}
          </div>
          ${!isRevoked ? `<button class="btn btn-ghost mcp-clients-revoke-btn" data-token-id="${escapeHtml(c.id)}">Revoke</button>` : ''}
        </div>
      `;
    };

    setTrustedHtml(container, trustedHtml(active.map(renderClient).join('')
      + (revoked.length > 0 ? `<div class="mcp-clients-revoked-section"><div class="mcp-clients-revoked-label">Revoked</div>${revoked.map(renderClient).join('')}</div>` : ''), "legacy direct innerHTML migration"));
  }
}
