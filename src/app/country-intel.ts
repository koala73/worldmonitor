import { reportOpenFailure } from '@/services/open-failure';
import { countrySignalsFromMilitary, recoverCountrySignals } from '@/services/country-signals';
import { getPanelDisplayName } from '@/services/panel-display-name';
import { CountrySectionError } from '@/services/country-brief-error';
import { COUNTRY_ACTIVITY_BOUNDS, isCountryActivityCoordinate, projectCountryMilitaryActivity, projectCountryMilitarySignalCounts } from '@/services/country-military-activity';
import { CountryBriefController, projectChinaCountrySummary } from '@/components/CountryBriefController';
import { createWebsiteCountryBriefSource } from '@/services/country-brief-source';
import { hasTemporalBaselineSnapshot } from '@/services/temporal-baseline';
import { isBriefAviationDisruption } from '@/services/country-aviation-context';
import type { AirportDelayAlert } from '@/services/aviation';
import { withTimeout } from '@/utils/with-timeout';
import { hasPlottableCoords } from '@/utils/plottable-coords';
import type { AppContext, AppModule, CountryBriefSignals } from '@/app/app-context';
import type { CountrySignalCounts } from '@/types';
import { getSignalAggregator } from '@/app/lazy-services';
import type { CountrySignalCluster } from '@/services/signal-aggregator';
import { premiumFetch } from '@/services/premium-fetch';
import type {
  CountryDeepDiveEconomicIndicator,
  CountryDeepDiveMilitarySummary,
  CountryDeepDiveSignalDetails,
  ChinaCountrySummaryData,
  CountryIntelData,
} from '@/components/CountryBriefPanel';
import { reverseGeocode } from '@/utils/reverse-geocode';
import { yieldToMain } from '@/utils/after-paint';
import { effectivePubDateMs } from '@/services/feed-date';
import type { CountryCoverageEvent } from '@/services/country-coverage';
import { resolveCountryCode } from '../../shared/country-code-resolve';
import { reconcileCountryTimelineIncidents } from '../../shared/country-timeline-events';
import { loadHostCountryMilitaryActivity } from '@/services/country-military-activity';
import type { QualifiedCountrySignals } from '../../shared/country-signal-observations';
import {
  COUNTRY_ALIASES,
  countryTermIndex,
  escapeRegExp,
  firstMentionPosition,
  getCountryHeadlineContextTerms,
  getCountryHeadlineNames,
  getCountrySearchTerms,
  getOtherCountryTerms,
  isCountryHeadline,
  isCountryMentioned,
} from '../../shared/country-headline-match';
import {
  canonicalizeCountryCode,
  getCountryAtCoordinates,
  getCountryNearCoordinates,
  getCountryCentroid,
  hasCountryGeometry,
  isCountryGeometryLoaded,
  ME_STRIKE_BOUNDS,
  preloadCountryGeometry,
} from '@/services/country-geometry';
import { getCountryData, TIER1_COUNTRIES, type CountryScore } from '@/services/country-instability';
import { getCachedCountryScore, normalizeCiiCountryCode } from '@/services/cached-risk-scores';
import { dataFreshness } from '@/services/data-freshness';
import { collectStoryData } from '@/services/story-data';
// StoryModal is lazy-imported at its call site (below), and its render path
// lazy-imports story-renderer, so both stay off the eager boot graph.
// renderStoryToCanvas was already made dynamic in #4486; #4571 closes the
// remaining StoryModal eager edge. The modal opens on user interaction
// (post-paint), so the import() latency is hidden.

import { hasPremiumAccess, readClientEntitlementBelief } from '@/services/panel-gating';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { showMapContextMenu, type MapContextMenuItem } from '@/components/MapContextMenu';
import { MapLocateControl } from '@/components/MapLocateControl';
import { claimMapUrlCentre, releaseMapUrlCentreOnUserMove } from '@/app/orbital-map-focus';
import { BETA_MODE } from '@/config/beta';
import { mlWorker } from '@/services/ml-worker';
import { isHeadlineMemoryEnabled } from '@/services/ai-flow-settings';
import { t, getCurrentLanguage } from '@/services/i18n';
import { copyText } from '@/utils/copy-text';
import { trackCountrySelected, trackCountryBriefOpened } from '@/services/analytics';
import { isDesktopRuntime, toApiUrl } from '@/services/runtime';
import { raceWebMcpAbort, throwIfWebMcpAborted } from '@/services/webmcp';
import type { StrategicPosturePanel } from '@/components/StrategicPosturePanel';
import type { NewsItem } from '@/types';
import {
  briefContextHeadlines,
  buildBriefSourceContextLines,
  collectBriefSources,
  type BriefSource,
} from '@/utils/brief-sources';
import type { IntelBriefEvidence } from '@/utils/format-intel-brief';
import { preloadInfrastructureTables } from '@/services/related-assets';
import { preloadMilitaryBases } from '@/services/military-base-config';
import { toFlagEmoji } from '@/utils/country-flag';
import type { DependencyGraph } from '@/services/infrastructure-cascade';
import { getActiveFrameworkForPanel, subscribeFrameworkChange } from '@/services/analysis-framework-store';
import { buildImfEconomicIndicators, type ImfCountryBundle } from '@/services/imf-country-data';
import { CHINA_DECISION_SIGNAL_GROUP_IDS } from '../../shared/china-decision-signal-manifest';
import { showToast as showGlobalToast } from '@/utils/toast';
import { vesselTypeLabel } from '@/utils/vessel-type-label';
import { watchOrbitalEvidence, watchOrbitalRoute } from '@/app/orbital-route';
import { orbitalMapViewFor, setOrbitalMapView } from '@/app/orbital-map-focus';

// Iran-events domain sunset (war ended 2026-07). Default OFF: no strikes in the
// country deep-dive or the AI brief. Set VITE_ENABLE_IRAN_ATTACKS=true to restore.
// Guarded with the client-runtime check so node:test never dereferences import.meta.env.
const IRAN_ATTACKS_ENABLED = typeof window !== 'undefined' && import.meta.env.VITE_ENABLE_IRAN_ATTACKS === 'true';

type MilitarySignalField = 'militaryFlights' | 'militaryVessels' | 'militaryFlightsInCountry' | 'militaryVesselsInCountry';
type WebsiteCountrySignals = Omit<CountryBriefSignals, MilitarySignalField> & Pick<CountrySignalCounts, MilitarySignalField>;

type IntlDisplayNamesCtor = new (
  locales: string | string[],
  options: { type: 'region' }
) => { of: (code: string) => string | undefined };

type CountryStockSnapshot = {
  available: boolean;
  code: string;
  symbol: string;
  indexName: string;
  price: string;
  weekChangePercent: string;
  currency: string;
  fetchedAt: string;
};

type CountryIntelBriefResult = {
  brief: string;
  sources: BriefSource[];
  evidence: IntelBriefEvidence[];
  generatedAt?: string | number;
  cached?: boolean;
  accessNotice?: CountryIntelData['accessNotice'];
};

type PendingCountryBriefRequest = {
  token: number;
  owner: 'human' | 'agent';
  /** Set by a map click or map menu: closing the brief returns focus here. */
  returnTarget?: HTMLElement;
};

export type CountryBriefOpenOptions = {
  maximize?: boolean;
  trackAnalytics?: boolean;
  /** Acknowledges that the requested country page is visibly presented. */
  onPresented?: () => void;
  /** Cancels an agent-owned open before it presents visible UI. */
  signal?: AbortSignal;
  /**
   * Who initiated this open, for request arbitration only. An agent open never
   * evicts a pending human one (see claimBriefRequest). Callers that omit it
   * fall back to the AbortSignal heuristic, which no longer holds on its own:
   * no shipping browser supplies a target-side signal to WebMCP tools, so an
   * agent path without a signal must state its ownership explicitly.
   */
  owner?: 'agent' | 'human';
};

type CountryPresentation = {
  page: NonNullable<AppContext['countryBriefPage']>;
  code: string;
  score: CountryScore | null;
  stock: CountryStockSnapshot | null;
  imf: ImfCountryBundle | null;
  refreshGeneration: number;
  signalDetailsPending: boolean;
  briefAccessNotice?: CountryIntelData['accessNotice'];
  briefAccessRevision?: number;
  /** The brief fell back to signal rows and there were none, so a refresh may still fill it. */
  emptySignalBrief?: boolean;
};

const AVIATION_SIGNAL_TIMEOUT_MS = 2500;
/** Town scale: the share grid's 0.01° cell stays well inside the view. */
const LOCATE_ZOOM = 9;
// About 5 km: absorbs simplified coastlines without crossing a strait into the neighbour of an outline-less state like Singapore.
const LOCATE_COAST_TOLERANCE_DEG = 0.05;

// The timeline (and the d3 modules it draws with) renders only inside an open
// country brief, so it loads on the first mount instead of with the dashboard.
let countryTimelineModule: Promise<typeof import('@/components/CountryTimeline')> | null = null;
function loadCountryTimeline(): Promise<typeof import('@/components/CountryTimeline')> {
  countryTimelineModule ??= import('@/components/CountryTimeline').catch((error: unknown) => {
    countryTimelineModule = null;
    throw error;
  });
  return countryTimelineModule;
}

export class CountryIntelManager implements AppModule {
  private ctx: AppContext;
  private briefRequestToken = 0;
  // Bumped on every timeline mount and teardown so a timeline chunk that
  // resolves late cannot mount over a newer brief or a closed page.
  private timelineMountToken = 0;
  private pendingBriefRequest: PendingCountryBriefRequest | null = null;
  private mapReturnTarget: HTMLElement | null = null;
  private visibleBriefOwner: PendingCountryBriefRequest['owner'] | null = null;
  private briefStateListener: ((state: { visible: boolean; maximized: boolean }) => void) | null = null;
  private frameworkUnsubscribe: (() => void) | null = null;
  private _fwDebounce: ReturnType<typeof setTimeout> | null = null;
  // Re-fire PRO-gated country sections on false→true entitlement transition.
  // Without this, a user who opens a country brief before Clerk resolves
  // keeps seeing empty national-debt / sanctions / comtrade / tariff cards
  // until they reselect the country or reload. Tracks the last-seen
  // entitlement so unrelated auth events (session refresh, prefs sync)
  // don't re-hammer fetchProSections.
  private authUnsubscribe: (() => void) | null = null;
  private orbitalRouteUnsubscribe: (() => void) | null = null;
  private locateControl: MapLocateControl | null = null;
  private orbitalEvidenceUnsubscribe: (() => void) | null = null;
  private orbitalMapFocusUnsubscribe: (() => void) | null = null;
  private entitlementUnsubscribe: (() => void) | null = null;
  private lastHadPremium = false;
  private briefAccessRevision = 0;
  private currentCountryPresentation: CountryPresentation | null = null;
  private countryController: CountryBriefController | null = null;
  private qualifiedSource = createWebsiteCountryBriefSource();
  private qualifiedMilitary: { code: string; page: NonNullable<AppContext['countryBriefPage']>; presentation: CountryPresentation | null; revision: number | undefined; signal: AbortSignal; promise: ReturnType<typeof loadHostCountryMilitaryActivity> } | null = null;
  private qualifiedSignals: QualifiedCountrySignals | null = null;
  private qualifiedMilitarySummary: { code: string; page: NonNullable<AppContext['countryBriefPage']>; value: CountryDeepDiveMilitarySummary; signalCounts: Pick<CountrySignalCounts, MilitarySignalField> } | null = null;
  private countryControllerPage: AppContext['countryBriefPage'] = null;
  private countryBriefPageLoading: Promise<boolean> | null = null;
  private currentCoverageEvents: CountryCoverageEvent[] = [];
  private coverageAbortController: AbortController | null = null;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
  }

  async init(): Promise<void> {
    await this.setupCountryIntel();
    this.initBriefListeners();
    this.orbitalMapFocusUnsubscribe = setOrbitalMapView(orbitalMapViewFor(() => this.ctx.map));
    this.orbitalRouteUnsubscribe = watchOrbitalRoute(() => this.ctx.map);
    this.orbitalEvidenceUnsubscribe = watchOrbitalEvidence(() => this.ctx.map);
  }

  /**
   * Wires brief-only listeners (framework change, auth/entitlement transitions).
   * Called by init() on direct construction and by CountryIntelLazyManager
   * after the chunk is lazily loaded.
   */
  initBriefListeners(): void {
    this.frameworkUnsubscribe = subscribeFrameworkChange('country-brief', () => {
      const page = this.ctx.countryBriefPage;
      if (!page?.isVisible()) return;
      const code = page.getCode();
      const name = page.getName() ?? code;
      if (!code || !name) return;
      if (this._fwDebounce) clearTimeout(this._fwDebounce);
      this._fwDebounce = setTimeout(() => {
        void this.openCountryBriefByCode(code, name).catch((err) => this.handleCountryBriefOpenError(err));
      }, 400);
    });

    let previousAuth = getAuthState();
    let previousBelief = readClientEntitlementBelief(previousAuth);
    this.lastHadPremium = hasPremiumAccess(previousAuth);
    const syncPremiumAccess = () => {
      const auth = getAuthState();
      const belief = readClientEntitlementBelief(auth);
      const premium = hasPremiumAccess(auth);
      const accessChanged = auth.user?.id !== previousAuth.user?.id
        || auth.isPending !== previousAuth.isPending || premium !== this.lastHadPremium
        || belief.authRole !== previousBelief.authRole || belief.entitlementTier !== previousBelief.entitlementTier;
      previousAuth = auth;
      previousBelief = belief;
      this.handlePremiumAccessTransition(premium);

      if (accessChanged) {
        this.briefAccessRevision++;
        this.refreshBriefForAccessChange();
      }
    };
    this.authUnsubscribe = subscribeAuthState(syncPremiumAccess);
    this.entitlementUnsubscribe = onEntitlementChange(syncPremiumAccess);
  }

  destroy(): void {
    this.locateControl?.destroy();
    this.locateControl = null;
    this.orbitalRouteUnsubscribe?.();
    this.orbitalRouteUnsubscribe = null;
    this.orbitalEvidenceUnsubscribe?.();
    this.orbitalEvidenceUnsubscribe = null;
    this.orbitalMapFocusUnsubscribe?.();
    this.orbitalMapFocusUnsubscribe = null;
    this.currentCountryPresentation = null;
    this.briefRequestToken++;
    this.countryController?.dispose();
    this.countryController = null;
    // Drop the handle without aborting in-flight body reads. WebKit rejects
    // those as unhandled `AbortError: Fetch is aborted` on panel teardown
    // (WORLDMONITOR-132) even when the coverage promise chain catches AbortError.
    this.coverageAbortController = null;
    this.pendingBriefRequest = null;
    if (this._fwDebounce) { clearTimeout(this._fwDebounce); this._fwDebounce = null; }
    this.timelineMountToken++;
    this.ctx.countryTimeline?.destroy();
    this.ctx.countryTimeline = null;
    this.ctx.countryBriefPage = null;
    this.countryBriefPageLoading = null;
    this.frameworkUnsubscribe?.();
    this.frameworkUnsubscribe = null;
    this.authUnsubscribe?.();
    this.authUnsubscribe = null;
    this.entitlementUnsubscribe?.();
    this.entitlementUnsubscribe = null;
  }

  private handlePremiumAccessTransition(nowPremium: boolean): void {
    if (nowPremium === this.lastHadPremium) return;
    this.lastHadPremium = nowPremium;
    this.qualifiedSignals = null;
    this.qualifiedMilitary = null;
    this.qualifiedMilitarySummary = null;
    this.qualifiedSource.clearLoadedData();

    const page = this.ctx.countryBriefPage;
    const openCode = page?.getCode();
    if (!page?.isVisible() || !openCode || openCode === '__loading__' || openCode === '__error__') return;

    page.syncCountryPremiumSectionsAccess?.(nowPremium);
    page.clearQualifiedCountrySignals?.();
    if (!nowPremium) {
      const summary = this.buildMilitarySummary(openCode, page.getName() ?? openCode);
      page.updateMilitaryActivity?.(summary);
      const latest = page.getSignalCounts?.();
      if (latest) page.updateSignals?.({ ...latest, ...this.getQualifiedMilitaryCounts(openCode) }, summary.coverageNotes);
    }
    this.getCountryController(page).refreshPremium();
    this.refreshOpenBrief();
  }

  private refreshBriefForAccessChange(): void {
    const presentation = this.currentCountryPresentation;
    if (!presentation?.briefAccessNotice || this.pendingBriefRequest
      || presentation.briefAccessRevision === this.briefAccessRevision
      || !this.isCurrentPresentation(presentation)) return;

    const { page, code } = presentation;
    void this.openCountryBriefByCode(code, page.getName() ?? code, {
      owner: this.visibleBriefOwner ?? 'human',
      trackAnalytics: false,
    })
      .catch(err => this.handleCountryBriefOpenError(err));
  }

  private handleCountryBriefOpenError(err: unknown): void {
    console.error('[CountryBrief] Failed to open country brief:', err);
    this.showToast('Country brief failed to open. Please try again.');
  }

  private claimBriefRequest(owner: PendingCountryBriefRequest['owner']): PendingCountryBriefRequest | null {
    const pendingRequest = this.pendingBriefRequest;
    if (
      owner === 'agent'
      && (
        (
          pendingRequest?.owner === 'human'
          && pendingRequest.token === this.briefRequestToken
        )
        || (
          this.visibleBriefOwner === 'human'
          && this.hasVisibleRealCountryBrief()
        )
      )
    ) {
      return null;
    }
    const request: PendingCountryBriefRequest = { token: ++this.briefRequestToken, owner };
    // The map hands its focus target to the request it starts, so the target
    // survives the brief module's first load and dies with the request.
    if (owner === 'human' && this.mapReturnTarget) request.returnTarget = this.mapReturnTarget;
    this.abortCountryCoverage();
    this.pendingBriefRequest = request;
    return request;
  }

  private abortCountryCoverage(): void {
    this.coverageAbortController?.abort();
    this.coverageAbortController = null;
  }

  private startCountryCoverageRequest(): AbortSignal {
    this.abortCountryCoverage();
    const controller = new AbortController();
    this.coverageAbortController = controller;
    return controller.signal;
  }

  private clearBriefRequest(request: PendingCountryBriefRequest): void {
    if (this.pendingBriefRequest === request) this.pendingBriefRequest = null;
  }

  private isCurrentBriefRequest(request: PendingCountryBriefRequest): boolean {
    return request.token === this.briefRequestToken;
  }

  /**
   * The brief returns focus to whatever was focused when it opened. A map
   * click leaves focus on an earlier control (a layer toggle, or `main`), so
   * hand focus to the map first: closing the brief then returns to the map.
   */
  private focusMapForBrief(): HTMLElement | null {
    const container = document.getElementById('mapContainer');
    if (!container) return null;
    if (!container.hasAttribute('tabindex')) container.tabIndex = -1;
    // A plain div cannot carry a name; as a group it can, and -1 keeps it out of the Tab order.
    if (!container.hasAttribute('role')) container.setAttribute('role', 'group');
    if (!container.hasAttribute('aria-label')) container.setAttribute('aria-label', getPanelDisplayName('map'));
    container.focus({ preventScroll: true });
    this.ctx.countryBriefPage?.returnFocusTo?.(container);
    return container;
  }

  /**
   * Opens a brief from the map. The open claims its request before its first
   * await, so the map target is offered only to that claim and never to a
   * later request from another entry point.
   */
  private openFromMap(open: () => Promise<void>): void {
    this.openFromMapWithTarget(this.focusMapForBrief(), open);
  }

  openFromMapWithTarget(target: HTMLElement | null, open: () => Promise<void>): void {
    this.mapReturnTarget = target;
    try {
      void open().catch((err) => this.handleCountryBriefOpenError(err));
    } finally {
      this.mapReturnTarget = null;
    }
  }

  private async setupCountryIntel(): Promise<void> {
    if (!this.ctx.map) return;
    this.ctx.map.onCountryClicked((countryClick) => {
      if (countryClick.code && countryClick.name) {
        trackCountrySelected(countryClick.code, countryClick.name, 'map');
        this.openFromMap(() => this.openCountryBriefByCode(countryClick.code!, countryClick.name!));
      } else {
        this.openFromMap(() => this.openCountryBrief(countryClick.lat, countryClick.lon));
      }
    });

    this.ctx.map.onMapContextMenu((payload) => {
      const items = [];
      if (payload.countryCode && payload.countryName) {
        items.push({
          label: t('contextMenu.openCountryBrief'),
          action: () => this.openFromMap(() => this.openCountryBriefByCode(payload.countryCode!, payload.countryName!)),
        });
      } else {
        items.push({
          label: t('contextMenu.openCountryBrief'),
          action: () => this.openFromMap(() => this.openCountryBrief(payload.lat, payload.lon)),
        });
      }
      items.push({
        label: t('contextMenu.satellitePasses'),
        action: () => {
          this.closeBriefForSatelliteSheet();
          void import('@/app/orbital-watch').then(({ openOrbitalWatch }) =>
            openOrbitalWatch({ lat: payload.lat, lon: payload.lon }, document.getElementById('mapContainer'), this.ctx.map))
            .catch(reportOpenFailure('orbital-watch'));
        },
      });
      items.push({
        label: t('contextMenu.copyCoordinates'),
        action: () => { void copyText(`${payload.lat.toFixed(5)}, ${payload.lon.toFixed(5)}`); },
      });
      showMapContextMenu(payload.screenX, payload.screenY, items);
    });

    const map = this.ctx.map;
    this.locateControl?.destroy();
    this.locateControl = new MapLocateControl({
      centre: (point) => {
        // The URL sync would write the user's own position into the address bar,
        // which shared links and analytics read. Keep the previous centre there
        // until the map's centre actually leaves the located point.
        // A globe or WebGL flight still reads a centre short of the point, so the
        // claim cannot judge the centre until the flight has landed or stopped.
        let token: number | null = null;
        let landed = false;
        claimMapUrlCentre(
          () => token === null || map.isViewportActionCurrent(token),
          { point, read: () => (landed ? map.getCenter() : null) },
        );
        token = map.setCenter(point.lat, point.lon, LOCATE_ZOOM);
        const land = () => { landed = true; };
        map.whenViewportSettled(token).then(land, land);
        releaseMapUrlCentreOnUserMove(document.getElementById('mapContainer'));
      },
      actions: (point) => this.locatedActions(point),
    });
    map.addMapControl(this.locateControl.element);
  }

  /**
   * The locate menu. The point is the user's own position cut to the share grid, so
   * the country comes from the local outlines only, never the reverse-geocode API.
   */
  // The satellite sheet docks where the brief does and both close on Escape, so only one stays open.
  private closeBriefForSatelliteSheet(): void {
    if (this.ctx.countryBriefPage?.isVisible()) this.ctx.countryBriefPage.hide();
  }

  private async locatedActions(point: { lat: number; lon: number }): Promise<MapContextMenuItem[]> {
    const items: MapContextMenuItem[] = [];
    // A failed outline load must read as "location unavailable", not as "no country here".
    await preloadCountryGeometry();
    // The loader catches its own fetch failure and resolves with no outlines.
    if (!isCountryGeometryLoaded()) throw new Error('country outlines unavailable');
    const country = getCountryNearCoordinates(point.lat, point.lon, LOCATE_COAST_TOLERANCE_DEG);
    if (country) items.push({
      label: t('contextMenu.openCountryBrief'),
      action: () => {
        void this.openCountryBriefByCode(country.code, country.name)
          .catch((err) => this.handleCountryBriefOpenError(err));
      },
    });
    items.push({
      label: t('contextMenu.imageryEvidenceHere'),
      action: () => {
        this.closeBriefForSatelliteSheet();
        void import('@/app/orbital-watch').then(({ openOrbitalWatch }) =>
          openOrbitalWatch(point, document.getElementById('mapContainer'), this.ctx.map, { located: true }))
          .catch(reportOpenFailure('orbital-watch'));
      },
    });
    return items;
  }

  private getCountryController(page: NonNullable<AppContext['countryBriefPage']>): CountryBriefController {
    if (!this.countryController || this.countryControllerPage !== page) {
      this.countryController?.dispose();
      this.countryController = new CountryBriefController(this.qualifiedSource, page);
      this.countryControllerPage = page;
    }
    return this.countryController;
  }

  /**
   * Listen to the brief's open/close/maximize state. The page is a lazy chunk
   * created on first open, so the listener is held here and attached then.
   */
  onBriefStateChange(cb: (state: { visible: boolean; maximized: boolean }) => void): void {
    this.briefStateListener = cb;
    this.ctx.countryBriefPage?.onStateChange?.(cb);
  }

  private async ensureCountryBriefPage(): Promise<boolean> {
    if (this.ctx.countryBriefPage) return true;
    if (!this.ctx.map || this.ctx.isDestroyed) return false;
    if (this.countryBriefPageLoading) return this.countryBriefPageLoading;
    const loading = this.createCountryBriefPage();
    this.countryBriefPageLoading = loading;
    try {
      return await loading;
    } finally {
      if (this.countryBriefPageLoading === loading) this.countryBriefPageLoading = null;
    }
  }

  private async createCountryBriefPage(): Promise<boolean> {
    const { CountryDeepDivePanel } = await import('@/components/CountryDeepDivePanel');
    if (this.ctx.isDestroyed || !this.ctx.map) return false;
    this.ctx.countryBriefPage = new CountryDeepDivePanel(this.ctx.map);
    this.getCountryController(this.ctx.countryBriefPage);
    if (this.briefStateListener) this.ctx.countryBriefPage.onStateChange?.(this.briefStateListener);

    this.ctx.countryBriefPage.onClose(() => {
      this.currentCountryPresentation = null;
      this.briefRequestToken++;
      this.countryController?.dispose();
      // Keep the controller for the next open to cancel; closing must not
      // interrupt WebKit body reads.
      this.ctx.map?.clearCountryHighlight();
      this.timelineMountToken++;
      this.ctx.countryTimeline?.destroy();
      this.ctx.countryTimeline = null;
    });
    return true;
  }

  async openCountryBrief(lat: number, lon: number): Promise<void> {
    const request = this.claimBriefRequest('human');
    if (!request) return;
    try {
      if (!(await this.ensureCountryBriefPage())) return;
      if (!this.isCurrentBriefRequest(request) || this.ctx.isDestroyed) return;
      const page = this.ctx.countryBriefPage;
      if (!page) return;
      page.showLoading();
      if (request.returnTarget) page.returnFocusTo?.(request.returnTarget);

      const localGeo = getCountryAtCoordinates(lat, lon);
      if (localGeo) {
        if (!this.isCurrentBriefRequest(request)) return;
        await this.openCountryBriefByCodeForRequest(localGeo.code, localGeo.name, undefined, request, true);
        return;
      }

      const geo = await reverseGeocode(lat, lon);
      if (!this.isCurrentBriefRequest(request)) return;
      if (!geo) {
        page.hide();
        return;
      }

      await this.openCountryBriefByCodeForRequest(geo.code, geo.country, undefined, request, true);
    } finally {
      this.clearBriefRequest(request);
    }
  }

  async openCountryBriefByCode(
    code: string,
    country: string,
    opts?: CountryBriefOpenOptions,
  ): Promise<void> {
    throwIfWebMcpAborted(opts?.signal);
    // Reject a code with no country before claiming, so it cannot supersede a
    // pending valid open and strand its loading shell.
    if (!canonicalizeCountryCode(code)) return;
    const requestOwner = opts?.owner ?? (opts?.signal ? 'agent' : 'human');
    const request = this.claimBriefRequest(requestOwner);
    if (!request) return;
    await this.openCountryBriefByCodeForRequest(code, country, opts, request);
  }

  private async openCountryBriefByCodeForRequest(
    code: string,
    country: string,
    opts: CountryBriefOpenOptions | undefined,
    request: PendingCountryBriefRequest,
    loadingAlreadyShown = false,
  ): Promise<void> {
    const token = request.token;
    let pageShown = false;
    let showedLoading = loadingAlreadyShown;
    let presentationStarted = false;

    try {
      throwIfWebMcpAborted(opts?.signal);
      if (!(await this.ensureCountryBriefPage())) return;
      throwIfWebMcpAborted(opts?.signal);
      if (token !== this.briefRequestToken || this.ctx.isDestroyed) return;
      const page = this.ctx.countryBriefPage;
      if (!page) return;
      // Map GeoJSON can still stamp Taiwan as CN-TW; APIs require ISO alpha-2.
      code = canonicalizeCountryCode(code);
      if (!code) {
        if (showedLoading) page.hide();
        return;
      }
      const hasVisibleBrief = this.hasVisibleRealCountryBrief();
      // An agent open must not replace visible state while it works. Ownership
      // is explicit because shipping WebMCP browsers omit the target signal.
      const preserveVisibleBrief = request.owner === 'agent' && hasVisibleBrief;
      if (!preserveVisibleBrief && (!hasVisibleBrief || page.getCode() !== code)) {
        if (!showedLoading) page.showLoading();
        showedLoading = true;
      }
      // Now that the brief is open, even on the module's first load, it takes
      // the map as its return target, whatever took focus while it loaded. A
      // coordinate open already handed it over with its loading brief; doing it
      // again after geocoding would pull focus from whatever the user opened since.
      if (request.returnTarget && !loadingAlreadyShown) page.returnFocusTo?.(request.returnTarget);
      if (opts?.trackAnalytics !== false) trackCountryBriefOpened(code);

      const canonicalName = TIER1_COUNTRIES[code] || CountryIntelManager.resolveCountryName(code);
      if (canonicalName !== code) country = canonicalName;
      const isChina = code.toUpperCase() === 'CN';

      let signals = await raceWebMcpAbort(
        this.getCountrySignals(code, country),
        opts?.signal,
      );
      throwIfWebMcpAborted(opts?.signal);
      if (token !== this.briefRequestToken || this.ctx.isDestroyed || this.ctx.countryBriefPage !== page) return;

      const score = getCachedCountryScore(normalizeCiiCountryCode(code));
      this.qualifiedSource.clearLoadedData();
      this.qualifiedMilitary = null;
      this.qualifiedMilitarySummary = null;
      signals = { ...signals, ...this.getQualifiedMilitaryCounts(code) };
      presentationStarted = true;
      page.show(country, code, score, signals);
      pageShown = true;
      const presentation: CountryPresentation = {
        page, code, score, stock: null, imf: null, refreshGeneration: 0, signalDetailsPending: true,
      };
      this.currentCountryPresentation = presentation;
      const signalGeneration = presentation.refreshGeneration;
      this.currentCoverageEvents = [];
      this.visibleBriefOwner = request.owner;
      this.clearBriefRequest(request);
      // Agent selection needs to acknowledge the visible UI transition, not
      // wait for the slower background intelligence/LLM enrichment below.
      // Keep the callback observational so a consumer cannot break the human
      // country-open path by throwing from its acknowledgement handler.
      try {
        opts?.onPresented?.();
      } catch {
        // The page is already visible; enrichment should continue normally.
      }
      const updateChinaSummary = (data: ChinaCountrySummaryData): void => {
        if (!isChina || token !== this.briefRequestToken || this.ctx.countryBriefPage?.getCode()?.toUpperCase() !== 'CN') return;
        this.ctx.countryBriefPage.updateChinaCountrySummary?.(data);
      };
      if (isChina) {
        import('@/services/china-decision-signals').then(({ getChinaDecisionSignalsData }) => getChinaDecisionSignalsData()).then((snapshot) => {
          if (
            token !== this.briefRequestToken
            || this.ctx.countryBriefPage?.getCode()?.toUpperCase() !== 'CN'
          ) return;
          updateChinaSummary(projectChinaCountrySummary(snapshot));
        }).catch(() => {
          updateChinaSummary({
            groups: CHINA_DECISION_SIGNAL_GROUP_IDS.map((id) => ({
              id,
              state: 'unavailable',
              signals: [],
              unavailableReason: t('countryBrief.china.decisionSignalsUnavailable'),
            })),
          });
        });

      }
      // Yield so the deep-dive panel paint lands before the map catch-up
      // (highlightCountry deck rebuild + fitCountry fitBounds animation) — country
      // click is the field #1 INP offender, presentation-delay-dominated (#4617).
      // Re-check the staleness guard after the new async gap so a newer country
      // open can't be painted over by this one.
      await yieldToMain();
      if (token !== this.briefRequestToken || this.ctx.isDestroyed || this.ctx.countryBriefPage !== page) return;
      this.ctx.map?.highlightCountry(code);
      this.ctx.map?.fitCountry(code);

      if (opts?.maximize) {
        requestAnimationFrame(() => {
          const panel = this.ctx.countryBriefPage;
          if (panel?.isVisible() && panel.getCode() === code) {
            panel.maximize?.();
          }
        });
      }
      const { stockPromise } = this.getCountryController(page).hydrate(code, country, {
        stock: stock => {
          if (!this.isCurrentPresentation(presentation)) return;
          presentation.stock = stock;
          this.renderCountryEconomics(presentation);
        },
        imf: bundle => {
          if (!this.isCurrentPresentation(presentation)) return;
          presentation.imf = bundle;
          this.renderCountryEconomics(presentation);
        },
      });
      const militarySummary = this.buildMilitarySummary(code, country);
      page.updateMilitaryActivity?.(militarySummary);
      // Nothing here needs the signal reads below, which can take seconds.
      let filteredNews = this.getLoadedCountryNews(country, code);
      let countryHeadlines: NewsItem[] = [];
      let drawnNews: string | undefined;
      const drawNews = () => {
        const items = [...filteredNews, ...countryHeadlines];
        // A copy of every field, because fields such as `threat` change in place.
        const next = JSON.stringify(items);
        if (next === drawnNews) return;
        drawnNews = next;
        page.updateNews(items);
      };
      drawNews();
      const countrySearchTerms = CountryIntelManager.getCountrySearchTerms(country, code);
      const coverageSignal = this.startCountryCoverageRequest();
      void import('@/services/country-coverage')
        .then(({ fetchCountryCoverage }) => fetchCountryCoverage(country, countrySearchTerms, {
          signal: coverageSignal,
          countryCode: code,
          headlineNames: CountryIntelManager.getCountryHeadlineNames(country, code),
          headlineContextTerms: CountryIntelManager.getCountryHeadlineContextTerms(code),
          isCountryHeadline: title => CountryIntelManager.isCountryHeadline(title, country, code),
        }))
        .then((coverage) => {
          if (
            coverageSignal.aborted
            || token !== this.briefRequestToken
            || this.ctx.countryBriefPage?.getCode() !== code
          ) return;
          countryHeadlines = coverage.headlines.filter(item => (
            CountryIntelManager.isCountryHeadline(item.title, country, code)
          ));
          drawNews();
          this.currentCoverageEvents = coverage.timelineEvents.filter(event => CountryIntelManager.isCountryMentioned(event.label, country, code));
          void this.mountCountryTimeline(code, country, this.currentCoverageEvents);
        })
        .catch((error) => {
          if (
            coverageSignal.aborted
            || (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
          ) return;
          console.warn('[CountryBrief] country coverage fetch failed:', error);
        });

      if (getCountryCentroid(code, ME_STRIKE_BOUNDS)) page.updateInfrastructure(code);
      const openedWithOutline = isCountryGeometryLoaded();
      let outlineFailed = false;
      const drawPlaces = () => {
        void Promise.all([
          preloadCountryGeometry(),
          preloadMilitaryBases().catch(() => []),
          preloadInfrastructureTables().catch(() => {}),
        ])
          .then(() => {
            if (this.ctx.countryBriefPage?.getCode() === code) {
              this.ctx.countryBriefPage.updateInfrastructure(code);
              this.ctx.countryBriefPage.updateMilitaryActivity?.(this.buildMilitarySummary(code, country));
            }
          })
          .catch(() => {});
        if (openedWithOutline) return;
        // Events placed only by coordinates need the country outline.
        void preloadCountryGeometry()
          .then(() => {
            outlineFailed = !isCountryGeometryLoaded();
            if (!outlineFailed && this.isCurrentPresentation(presentation)) return this.refreshOpenTimeline();
          })
          .catch(() => {});
      };
      void this.mountCountryTimeline(code, country);
      drawPlaces();

      if (signalGeneration === presentation.refreshGeneration) {
        page.updateSignals?.({ ...signals, ...this.getQualifiedMilitaryCounts(code) }, militarySummary.coverageNotes);
        try {
          const signalDetails = await this.buildSignalDetails(code);
          if (token === this.briefRequestToken && this.isCurrentPresentation(presentation) && signalGeneration === presentation.refreshGeneration) {
            presentation.signalDetailsPending = false;
            if (signalDetails) page.updateSignalDetails?.(signalDetails);
            if (this.qualifiedSignals?.countryCode === code) page.updateQualifiedCountrySignals?.(this.qualifiedSignals);
          }
        } catch (err) {
          console.warn('[CountryBrief] signal details unavailable:', err);
          if (token === this.briefRequestToken && this.isCurrentPresentation(presentation) && signalGeneration === presentation.refreshGeneration) {
            presentation.signalDetailsPending = false;
            page.setSectionFailure?.('signals', 'unavailable', 'Aggregate severity and recent high-severity observations are unavailable.');
          }
        }
      }
      if (!this.isCurrentPresentation(presentation)) return;
      this.renderCountryEconomics(presentation);
      if (outlineFailed) drawPlaces();

      // News can load, or change severity, during the signal reads; nothing else redraws it.
      filteredNews = this.getLoadedCountryNews(country, code);
      drawNews();

      try {
        const context: Record<string, unknown> = {};
        // Loads beside the awaits below; the brief prompt reads it synchronously.
        const infrastructureGraph = import('@/services/infrastructure-cascade')
          .then((m) => m.buildDependencyGraph, () => null);
        Object.assign(context, signals);

        const aggregator = await getSignalAggregator();
        if (token !== this.briefRequestToken || this.ctx.countryBriefPage?.getCode() !== code) return;
        const countryCluster = aggregator.getCountryClusters().find((c) => c.country === code);
        if (countryCluster) {
          context.convergenceScore = countryCluster.convergenceScore;
          context.signalTypes = [...countryCluster.signalTypes];
        }

        const convergences = aggregator.getRegionalConvergence()
          .filter((r) => r.countries.includes(code));
        if (convergences.length) {
          context.regionalConvergence = convergences.map((r) => r.description);
        }

        if (this.ctx.intelligenceCache.advisories) {
          const countryAdvisories = this.ctx.intelligenceCache.advisories.filter(a => a.country === code);
          if (countryAdvisories.length > 0) {
            context.travelAdvisories = countryAdvisories.map(a => ({ source: a.source, level: a.level, title: a.title }));
          }
        }

        const groundingNews = filteredNews.slice(0, 15);
        const briefSources = collectBriefSources(groundingNews, 6);
        const headlines = briefContextHeadlines(groundingNews);
        if (headlines.length) context.headlines = headlines;
        if (briefSources.length) context.briefSources = briefSources;
        const briefHeadlines = (context.headlines as string[] | undefined) || [];

        const stockData = await stockPromise;
        if (token !== this.briefRequestToken || this.ctx.countryBriefPage?.getCode() !== code) return;
        if (stockData?.available) {
          context.stockIndex = this.formatStockIndex(stockData);
        }

        let briefText = '';
        let briefResult: CountryIntelBriefResult | null = null;
        try {
          // Temporal feed can arrive after the initial signal snapshot; re-read
          // so chips, prompt, and fallback lines share one fresh observation set.
          const [nextSignals, buildDependencyGraph] = await Promise.all([
            this.getCountrySignals(code, country),
            infrastructureGraph,
          ]);
          signals = nextSignals;
          if (token !== this.briefRequestToken || this.ctx.countryBriefPage?.getCode() !== code) return;
          if (!this.isCurrentPresentation(presentation)) return;
          const currentScore = presentation.score;
          if (signalGeneration === presentation.refreshGeneration) {
            this.commitCountryScore(presentation, currentScore, signals);
          }
          Object.assign(context, signals);
          if (currentScore) {
            context.score = currentScore.score;
            context.level = currentScore.level;
            context.trend = currentScore.trend;
            context.components = currentScore.components;
            context.change24h = currentScore.change24h;
          }

          let contextSnapshot = this.buildBriefContextSnapshot(country, code, currentScore, signals, context, buildDependencyGraph);

          if (isHeadlineMemoryEnabled() && mlWorker.isAvailable && mlWorker.isModelLoaded('embeddings') && briefHeadlines.length > 0) {
            try {
              const results = await mlWorker.vectorStoreSearch(briefHeadlines.slice(0, 3), 5, 0.3);
              if (token !== this.briefRequestToken || this.ctx.countryBriefPage?.getCode() !== code) return;
              // Asked again: it may have been turned off in another tab meanwhile.
              if (results.length > 0 && isHeadlineMemoryEnabled()) {
                const historical = results.map(r =>
                  `- ${r.text} (${new Date(r.pubDate).toISOString().slice(0, 10)})`
                ).join('\n').slice(0, 350);
                contextSnapshot = contextSnapshot.slice(0, 1800)
                  + `\n[BEGIN HISTORICAL DATA]\n${historical}\n[END HISTORICAL DATA]`;
              }
            } catch { /* RAG unavailable */ }
          }

          const countryFw = getActiveFrameworkForPanel('country-brief');
          // A denial can arrive after a sign-in or an entitlement change.
          presentation.briefAccessRevision = this.briefAccessRevision;
          briefResult = await this.fetchCountryIntelBrief(code, contextSnapshot, countryFw?.systemPromptAppend ?? '');
          briefText = briefResult.brief;
        } catch { /* server unreachable */ }
        if (!this.isCurrentBriefRequest(request) || !this.isCurrentPresentation(presentation)) return;

        const accessNotice = briefResult?.accessNotice;
        presentation.briefAccessNotice = accessNotice;
        presentation.emptySignalBrief = false;
        if (briefText) {
          this.ctx.countryBriefPage?.updateBrief({
            brief: briefText,
            country,
            code,
            sources: briefResult?.sources ?? [],
            evidence: briefResult?.evidence,
            generatedAt: briefResult?.generatedAt,
            cached: briefResult?.cached,
          });
        } else {
          let fallbackBrief = '';
          const sumModelId = BETA_MODE ? 'summarization-beta' : 'summarization';
          if (briefHeadlines.length >= 2 && mlWorker.isAvailable && mlWorker.isModelLoaded(sumModelId)) {
            try {
              const lang = getCurrentLanguage();
              const prompt = lang === 'fr'
                ? `Résumez la situation actuelle en ${country} à partir de ces titres : ${briefHeadlines.slice(0, 8).join('. ')}`
                : `Summarize the current situation in ${country} based on these headlines: ${briefHeadlines.slice(0, 8).join('. ')}`;

              const [summary] = await mlWorker.summarize([prompt], BETA_MODE ? 'summarization-beta' : undefined);
              if (summary && summary.length > 20) fallbackBrief = summary;
            } catch { /* T5 failed */ }
          }
          if (!this.isCurrentBriefRequest(request) || !this.isCurrentPresentation(presentation)) return;

          if (fallbackBrief) {
            this.ctx.countryBriefPage?.updateBrief({ brief: fallbackBrief, country, code, fallback: true, accessNotice, sources: briefSources });
          } else {
            const lines = this.buildFallbackSignalLines(presentation.score, signals, country, context);
            if (lines.length > 0) {
              this.ctx.countryBriefPage?.updateBrief({ brief: lines.join('\n'), country, code, fallback: true, signalRows: true, accessNotice });
            } else {
              presentation.emptySignalBrief = true;
              // Only the desktop app has a Settings field for the key; web
              // visitors get the page's neutral "unavailable" text.
              this.ctx.countryBriefPage?.updateBrief({
                brief: '', country, code, accessNotice,
                error: isDesktopRuntime() ? 'No AI service available. Configure OPENROUTER_API_KEY in Settings for full briefs.' : undefined,
              });
            }
          }
        }
      } catch (err) {
        console.error('[CountryBrief] fetch error:', err);
        if (token !== this.briefRequestToken || this.ctx.countryBriefPage?.getCode() !== code) return;
        this.ctx.countryBriefPage?.updateBrief({ brief: '', country, code, error: 'Failed to generate brief' });
      }
    } catch (err) {
      if (
        opts?.signal?.aborted
        || (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')
      ) {
        const activePage = this.ctx.countryBriefPage;
        const activeCode = activePage?.getCode();
        if (
          token === this.briefRequestToken
          && showedLoading
          && activePage?.isVisible()
          && (activeCode === '__loading__' || activeCode === '__error__')
        ) {
          activePage.hide();
        }
        throwIfWebMcpAborted(opts?.signal);
        throw err;
      }
      if (token !== this.briefRequestToken) {
        console.warn('[CountryBrief] Superseded country brief open failed after it was stale:', err);
        return;
      }
      console.error('[CountryBrief] Failed to open country brief:', err);
      if (!pageShown) {
        const activePage = this.ctx.countryBriefPage;
        const activeCode = activePage?.getCode();
        // show() can throw after it replaces the loading shell, including a
        // same-country reopen that never set __loading__ or __error__ (#9710).
        const failedPresentation = presentationStarted && !!activePage?.isVisible();
        const failedLoadingShell = showedLoading
          && !!activePage?.isVisible()
          && (activeCode === '__loading__' || activeCode === '__error__');
        if (failedPresentation || failedLoadingShell) activePage?.hide();
        this.showToast('Country brief failed to open. Please try again.');
      }
    } finally {
      this.clearBriefRequest(request);
      if (this.isCurrentBriefRequest(request) && !opts?.signal?.aborted) this.refreshBriefForAccessChange();
    }
  }

  private hasVisibleRealCountryBrief(): boolean {
    const page = this.ctx.countryBriefPage;
    if (!page?.isVisible()) return false;
    const activeCode = page.getCode();
    return !!activeCode && activeCode !== '__loading__' && activeCode !== '__error__';
  }

  private getLoadedCountryNews(country: string, code: string): NewsItem[] {
    return this.ctx.allNews.filter((item) => (
      CountryIntelManager.isCountryHeadline(item.title, country, code)
    )).sort((a, b) => {
      const severityDelta = this.newsSeverityRank(b) - this.newsSeverityRank(a);
      if (severityDelta !== 0) return severityDelta;
      return effectivePubDateMs(b) - effectivePubDateMs(a);
    });
  }

  private isCurrentPresentation(presentation: CountryPresentation): boolean {
    return this.currentCountryPresentation === presentation
      && !this.ctx.isDestroyed
      && this.ctx.countryBriefPage === presentation.page
      && presentation.page.isVisible()
      && presentation.page.getCode() === presentation.code;
  }

  private renderCountryEconomics(presentation: CountryPresentation): void {
    presentation.page.updateEconomicIndicators?.(this.buildEconomicIndicators(
      presentation.code, presentation.score, presentation.stock, presentation.imf,
    ));
  }

  private commitCountryScore(presentation: CountryPresentation, score: CountryScore | null, signals: WebsiteCountrySignals): void {
    if (!this.isCurrentPresentation(presentation)) return;
    presentation.score = score;
    presentation.page.updateScore?.(score, { ...signals, ...this.getQualifiedMilitaryCounts(presentation.code) });
    this.renderCountryEconomics(presentation);
  }

  refreshOpenBrief(): void {
    const presentation = this.currentCountryPresentation;
    if (!presentation || !this.isCurrentPresentation(presentation)) return;
    const { page, code } = presentation;
    this.qualifiedSource.clearLoadedData();
    this.qualifiedMilitary = null;
    const name = TIER1_COUNTRIES[code] ?? CountryIntelManager.resolveCountryName(code);
    const generation = ++presentation.refreshGeneration;
    void this.getCountrySignals(code, name)
      .then(async (signals) => {
        if (!this.isCurrentPresentation(presentation) || generation !== presentation.refreshGeneration) return;
        const score = getCachedCountryScore(normalizeCiiCountryCode(code));
        this.commitCountryScore(presentation, score, signals);
        presentation.signalDetailsPending = true;
        page.updateSignals?.({ ...signals, ...this.getQualifiedMilitaryCounts(code) }, this.buildMilitarySummary(code, name).coverageNotes);
        // Signal-row assessments embed temporal status inline; refresh that copy
        // when chips change so unavailable/zero/global context stays consistent.
        // Local-model prose also carries the Fallback badge but is left alone.
        const showsSignalRows = page.isSignalRowsBrief?.() === true;
        if (showsSignalRows || presentation.emptySignalBrief) {
          const { stock } = presentation;
          const lines = this.buildFallbackSignalLines(score, signals, name, stock?.available ? { stockIndex: this.formatStockIndex(stock) } : {});
          // Rows that cleared must go too; an already empty brief has nothing to redraw.
          if (showsSignalRows || lines.length > 0) {
            presentation.emptySignalBrief = lines.length === 0;
            page.updateBrief({ brief: lines.join('\n'), country: name, code, fallback: true, signalRows: true, accessNotice: presentation.briefAccessNotice });
          }
        }
        try {
          const details = await this.buildSignalDetails(code);
          if (this.isCurrentPresentation(presentation) && generation === presentation.refreshGeneration) {
            presentation.signalDetailsPending = false;
            if (details) page.updateSignalDetails?.(details);
            if (this.qualifiedSignals?.countryCode === code) page.updateQualifiedCountrySignals?.(this.qualifiedSignals);
          }
        } catch (err) {
          console.warn('[CountryBrief] signal details unavailable:', err);
          if (this.isCurrentPresentation(presentation) && generation === presentation.refreshGeneration) {
            presentation.signalDetailsPending = false;
            page.setSectionFailure?.('signals', 'unavailable', 'Aggregate severity and recent high-severity observations are unavailable.');
          }
        }
      })
      .catch((err) => {
        console.warn('[CountryBrief] refreshOpenBrief signal fetch failed:', err);
        if (this.isCurrentPresentation(presentation) && generation === presentation.refreshGeneration && presentation.signalDetailsPending) {
          presentation.signalDetailsPending = false;
          page.setSectionFailure?.('signals', 'unavailable', 'Aggregate severity and recent high-severity observations are unavailable.');
        }
      });
  }

  refreshOpenMilitaryActivity(): void {
    const page = this.ctx.countryBriefPage;
    if (!page?.isVisible()) return;
    const code = page.getCode();
    if (!code || code === '__loading__' || code === '__error__') return;
    const country = page.getName() ?? TIER1_COUNTRIES[code] ?? CountryIntelManager.resolveCountryName(code);
    page.updateMilitaryActivity?.(this.buildMilitarySummary(code, country));
  }

  refreshOpenTimeline(): Promise<void> {
    const page = this.ctx.countryBriefPage;
    if (!page?.isVisible()) return Promise.resolve();
    const code = page.getCode();
    if (!code || code === '__loading__' || code === '__error__') return Promise.resolve();
    const country = page.getName() ?? CountryIntelManager.resolveCountryName(code);
    return this.mountCountryTimeline(code, country, this.currentCoverageEvents);
  }

  private async fetchCountryIntelBrief(code: string, contextSnapshot: string, framework = ''): Promise<CountryIntelBriefResult> {
    const lang = getCurrentLanguage();
    const params = new URLSearchParams({ country_code: code, lang });
    const trimmed = contextSnapshot.trim();
    const effectiveFramework = framework.slice(0, 2000);
    if (effectiveFramework && trimmed.length > 0) {
      params.set('context', trimmed.slice(0, 3800));
    }
    if (effectiveFramework) {
      params.set('framework', effectiveFramework);
    }

    const resp = await premiumFetch(toApiUrl(`/api/intelligence/v1/get-country-intel-brief?${params.toString()}`), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: this.ctx.countryBriefPage?.signal,
    });
    if (!resp.ok) {
      let accessNotice: CountryIntelBriefResult['accessNotice'];
      if (!isDesktopRuntime() && (resp.status === 401 || resp.status === 403)) {
        const { classifyDenialResponse, reconcileSessionDenial } = await import('@/services/premium-denial');
        const denial = await classifyDenialResponse(resp, readClientEntitlementBelief(getAuthState()));
        if (denial) {
          const auth = getAuthState();
          const verdict = reconcileSessionDenial(denial, auth.user !== null || auth.isPending);
          accessNotice = verdict === 'sign_in_required' ? 'sign-in'
            : verdict === 'upgrade_required' ? 'pro' : 'unavailable';
        }
      }
      return { brief: '', sources: [], evidence: [], accessNotice };
    }

    const body = (await resp.json()) as {
      brief?: string;
      sources?: BriefSource[];
      evidence?: unknown;
      generatedAt?: string | number;
      cached?: boolean;
    };
    return {
      brief: typeof body.brief === 'string' ? body.brief.trim() : '',
      sources: collectBriefSources(body.sources ?? [], 6),
      evidence: Array.isArray(body.evidence)
        ? body.evidence.filter((item): item is IntelBriefEvidence =>
          !!item && typeof item === 'object' && typeof (item as IntelBriefEvidence).id === 'string')
        : [],
      generatedAt: body.generatedAt,
      cached: body.cached,
    };
  }


  private formatStockIndex(stock: CountryStockSnapshot): string {
    return `${stock.indexName}: ${stock.price} (${parseFloat(stock.weekChangePercent) >= 0 ? '+' : ''}${stock.weekChangePercent}% week)`;
  }

  private buildFallbackSignalLines(
    score: CountryScore | null,
    signals: WebsiteCountrySignals,
    _country: string,
    context: Record<string, unknown>,
  ): string[] {
    const lines: string[] = [];
    if (score) {
      lines.push(t('countryBrief.fallback.instabilityIndex', {
        score: String(score.score),
        level: t(`countryBrief.levels.${score.level}`),
        trend: t(`countryBrief.trends.${score.trend}`),
      }));
    }
    if (signals.protests > 0) lines.push(t('countryBrief.fallback.protestsDetected', { count: String(signals.protests) }));
    if ((signals.militaryFlights ?? 0) > 0) lines.push(t('countryBrief.fallback.aircraftTracked', { count: String(signals.militaryFlights) }));
    if ((signals.militaryVessels ?? 0) > 0) lines.push(t('countryBrief.fallback.vesselsTracked', { count: String(signals.militaryVessels) }));
    if (signals.activeStrikes > 0) lines.push(t('countryBrief.fallback.activeStrikes', { count: String(signals.activeStrikes) }));
    if (signals.travelAdvisoryMaxLevel === 'do-not-travel') {
      lines.push(`⚠️ Travel advisory: Do Not Travel (${signals.travelAdvisories} source${signals.travelAdvisories > 1 ? 's' : ''})`);
    } else if (signals.travelAdvisoryMaxLevel === 'reconsider') {
      lines.push(`⚠️ Travel advisory: Reconsider Travel (${signals.travelAdvisories} source${signals.travelAdvisories > 1 ? 's' : ''})`);
    }
    if (signals.outages > 0) lines.push(t('countryBrief.fallback.internetOutages', { count: String(signals.outages) }));
    if (signals.criticalNews > 0) lines.push(`🚨 Critical headlines in scope: ${signals.criticalNews}`);
    if (signals.cyberThreats > 0) lines.push(`🛡️ Cyber threat indicators: ${signals.cyberThreats}`);
    if (signals.aisDisruptions > 0) lines.push(`🚢 Maritime AIS disruptions: ${signals.aisDisruptions}`);
    if (signals.satelliteFires > 0) lines.push(`🔥 Satellite fire detections: ${signals.satelliteFires}`);
    if (signals.radiationAnomalies > 0) lines.push(`☢️ Radiation anomalies: ${signals.radiationAnomalies}`);
    if ((signals.temporalAnomalies ?? 0) > 0) lines.push(`⏱️ Observed country temporal anomalies: ${signals.temporalAnomalies}`);
    if (signals.thermalEscalations > 0) lines.push(`🌡️ Thermal escalation clusters: ${signals.thermalEscalations}`);
    if (signals.earthquakes > 0) lines.push(t('countryBrief.fallback.recentEarthquakes', { count: String(signals.earthquakes) }));
    if (signals.orefHistory24h > 0) lines.push(`🚨 Sirens in past 24h: ${signals.orefHistory24h}`);
    if (typeof context.stockIndex === 'string' && context.stockIndex) {
      lines.push(t('countryBrief.fallback.stockIndex', { value: context.stockIndex }));
    }
    // A missing input qualifies the findings above; alone it is not a finding.
    if (lines.length > 0 && signals.temporalAnomalies === null) lines.push('⏱️ Country temporal anomaly observations unavailable.');
    return lines;
  }

  private buildBriefContextSnapshot(
    country: string,
    code: string,
    score: CountryScore | null,
    signals: WebsiteCountrySignals,
    context: Record<string, unknown>,
    buildDependencyGraph: (() => DependencyGraph) | null,
  ): string {
    const lines: string[] = [];
    lines.push(`Country: ${country} (${code})`);

    // Infrastructure grounding must appear early so it survives the context char limit
    const infraContext = buildDependencyGraph ? this.buildInfrastructureContext(code, buildDependencyGraph) : '';
    if (infraContext) lines.push(infraContext);

    const briefSources = collectBriefSources(
      Array.isArray(context.briefSources) ? context.briefSources as BriefSource[] : [],
      6,
    );
    if (briefSources.length > 0) {
      lines.push('Brief source articles:');
      lines.push(...buildBriefSourceContextLines(briefSources));
    }

    if (score) {
      lines.push(`CII: ${score.score}/100 (${score.level}), trend=${score.trend}, 24h_change=${score.change24h}`);
      lines.push(`CII components: unrest=${Math.round(score.components.unrest)}, conflict=${Math.round(score.components.conflict)}, security=${Math.round(score.components.security)}, information=${Math.round(score.components.information)}`);
    }

    lines.push(
      `Signals: critical_news=${signals.criticalNews}, protests=${signals.protests}, active_strikes=${signals.activeStrikes}, military_flights=${signals.militaryFlights}, military_vessels=${signals.militaryVessels}, outages=${signals.outages}, aviation_disruptions=${signals.aviationDisruptions}, travel_advisories=${signals.travelAdvisories}, oref_sirens=${signals.orefSirens}, oref_24h=${signals.orefHistory24h}, gps_jamming_hexes=${signals.gpsJammingHexes}, ais_disruptions=${signals.aisDisruptions}, satellite_fires=${signals.satelliteFires}, radiation_anomalies=${signals.radiationAnomalies}, temporal_anomalies=${signals.temporalAnomalies ?? 'unavailable'}, cyber_threats=${signals.cyberThreats}, earthquakes=${signals.earthquakes}, conflict_events=${signals.conflictEvents}, thermal_escalations=${signals.thermalEscalations}`,
      `Temporal counts are observed signals, not source coverage. Global context: temporal_anomalies=${signals.globalTemporalAnomalies ?? 'unavailable'}; these global observations are not attributed to ${country} and must not be included in its counts.`,
    );

    if (signals.travelAdvisoryMaxLevel) {
      lines.push(`Travel advisory max level: ${signals.travelAdvisoryMaxLevel}`);
    }

    if (signals.sanctionsDesignations > 0) {
      const newPart = signals.sanctionsNewDesignations > 0 ? `, +${signals.sanctionsNewDesignations} new` : '';
      lines.push(`Sanctions: ${signals.sanctionsDesignations} active designations${newPart}`);
    }

    if (signals.displacementOutflow > 0) {
      lines.push(`Displacement outflow: ${signals.displacementOutflow.toLocaleString('en-US')} persons`);
    }
    if (signals.climateStress > 0) {
      lines.push(`Climate stress: ${Math.round(signals.climateStress)}/100`);
    }
    if (signals.isTier1) {
      lines.push(`Major power: yes`);
    }

    const stockIndex = typeof context.stockIndex === 'string' ? context.stockIndex : '';
    if (stockIndex) lines.push(`Stock index: ${stockIndex}`);

    const convergenceScore = typeof context.convergenceScore === 'number' ? context.convergenceScore : null;
    const signalTypes = Array.isArray(context.signalTypes) ? context.signalTypes as string[] : [];
    if (convergenceScore != null || signalTypes.length > 0) {
      lines.push(`Signal convergence: score=${convergenceScore ?? 0}, types=${signalTypes.slice(0, 8).join(', ')}`);
    }

    const regionalConvergence = Array.isArray(context.regionalConvergence) ? context.regionalConvergence as string[] : [];
    if (regionalConvergence.length > 0) {
      lines.push(`Regional context: ${regionalConvergence.slice(0, 3).join(' | ')}`);
    }

    const headlines = Array.isArray(context.headlines) ? context.headlines as string[] : [];
    if (headlines.length > 0) {
      lines.push(`Headlines: ${headlines.slice(0, 6).join(' | ')}`);
    }

    return lines.join('\n');
  }

  private buildInfrastructureContext(code: string, buildDependencyGraph: () => DependencyGraph): string {
    try {
      const graph = buildDependencyGraph();
      const countryId = `country:${code}`;
      const incomingEdges = graph.incoming.get(countryId) || [];
      const parts: string[] = [];

      const cables = incomingEdges
        .filter(e => (e.type === 'serves' || e.type === 'lands_at') && e.from.startsWith('cable:'))
        .sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0))
        .slice(0, 3)
        .map(e => {
          const node = graph.nodes.get(e.from);
          const share = e.strength ? ` (${Math.round(e.strength * 100)}% capacity)` : '';
          return node ? `${node.name}${share}` : '';
        }).filter(Boolean);
      if (cables.length) parts.push(`Cables: ${cables.join(', ')}`);

      const pipes = incomingEdges
        .filter(e => e.type === 'serves' && e.from.startsWith('pipeline:'))
        .sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0))
        .slice(0, 3)
        .map(e => {
          const node = graph.nodes.get(e.from);
          const status = typeof node?.metadata?.status === 'string' ? node.metadata.status : undefined;
          return node ? `${node.name}${status ? ` (${status})` : ''}` : '';
        }).filter(Boolean);
      if (pipes.length) parts.push(`Pipelines: ${pipes.join(', ')}`);

      const ports = incomingEdges
        .filter(e => e.type === 'serves' && e.from.startsWith('port:'))
        .sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0))
        .slice(0, 3)
        .map(e => {
          const node = graph.nodes.get(e.from);
          const rank = node?.metadata?.rank as number | undefined;
          const type = node?.metadata?.type as string | undefined;
          return node ? `${node.name}${rank ? ` (rank #${rank}${type ? ', ' + type : ''})` : ''}` : '';
        }).filter(Boolean);
      if (ports.length) parts.push(`Ports: ${ports.join(', ')}`);

      const chokepoints = incomingEdges
        .filter(e => e.type === 'trade_dependency' && e.from.startsWith('chokepoint:'))
        .map(e => {
          const node = graph.nodes.get(e.from);
          const reason = e.metadata?.relationship as string | undefined;
          return node ? `${node.name}${reason ? ` (${reason})` : ''}` : '';
        }).filter(Boolean)
        .slice(0, 2);
      if (chokepoints.length) parts.push(`Waterways: ${chokepoints.join(', ')}`);

      return parts.length > 0 ? `Infrastructure exposure: ${parts.join(' | ')}` : '';
    } catch {
      return '';
    }
  }

  private mountCountryTimeline(
    code: string,
    country: string,
    coverageEvents: CountryCoverageEvent[] = [],
  ): Promise<void> {
    const token = ++this.timelineMountToken;
    this.ctx.countryTimeline?.destroy();
    this.ctx.countryTimeline = null;

    const mount = this.ctx.countryBriefPage?.getTimelineMount();
    if (!mount) return Promise.resolve();

    const structuredEvents: CountryCoverageEvent[] = [];
    const countryLower = country.toLowerCase();
    const hasGeoShape = hasCountryGeometry(code) || !!CountryIntelManager.COUNTRY_BOUNDS[code];
    const inCountry = (lat: number, lon: number) => hasGeoShape && this.isInCountry(lat, lon, code);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    if (this.ctx.intelligenceCache.protests?.events) {
      for (const e of this.ctx.intelligenceCache.protests.events) {
        if (e.country?.toLowerCase() === countryLower || inCountry(e.lat, e.lon)) {
          structuredEvents.push({
            timestamp: new Date(e.time).getTime(),
            lane: 'protest',
            label: e.title || `${e.eventType} in ${e.city || e.country}`,
            severity: e.severity === 'high' ? 'high' : e.severity === 'medium' ? 'medium' : 'low',
          });
        }
      }
    }

    if (this.ctx.intelligenceCache.earthquakes) {
      for (const eq of this.ctx.intelligenceCache.earthquakes) {
        if (inCountry(eq.location?.latitude ?? 0, eq.location?.longitude ?? 0) || eq.place?.toLowerCase().includes(countryLower)) {
          structuredEvents.push({
            timestamp: eq.occurredAt,
            lane: 'natural',
            label: `M${eq.magnitude.toFixed(1)} ${eq.place}`,
            severity: eq.magnitude >= 6 ? 'critical' : eq.magnitude >= 5 ? 'high' : eq.magnitude >= 4 ? 'medium' : 'low',
          });
        }
      }
    }

    if (this.ctx.intelligenceCache.military) {
      for (const f of this.ctx.intelligenceCache.military.flights) {
        if (hasGeoShape ? this.isInCountry(f.lat, f.lon, code) : f.operatorCountry?.toUpperCase() === code) {
          structuredEvents.push({
            timestamp: new Date(f.lastSeen).getTime(),
            lane: 'military',
            label: `${f.callsign} (${f.aircraftModel || f.aircraftType})`,
            severity: f.isInteresting ? 'high' : 'low',
          });
        }
      }
      for (const v of this.ctx.intelligenceCache.military.vessels) {
        if (hasGeoShape ? this.isInCountry(v.lat, v.lon, code) : v.operatorCountry?.toUpperCase() === code) {
          structuredEvents.push({
            timestamp: new Date(v.lastAisUpdate).getTime(),
            lane: 'military',
            label: `${v.name} (${vesselTypeLabel(v)})`,
            severity: v.isDark ? 'high' : 'low',
          });
        }
      }
    }

    const ciiData = getCountryData(code);
    if (ciiData?.conflicts) {
      for (const c of ciiData.conflicts) {
        structuredEvents.push({
          timestamp: new Date(c.time).getTime(),
          lane: 'conflict',
          label: `${c.eventType}: ${c.location || c.country}`,
          severity: c.fatalities > 0 ? 'critical' : 'high',
        });
      }
    }

    for (const e of this.getCountryStrikes(code, hasGeoShape)) {
      const rawTs = Number(e.timestamp) || 0;
      const ts = rawTs < 1e12 ? rawTs * 1000 : rawTs;
      structuredEvents.push({
        timestamp: ts,
        lane: 'conflict',
        label: e.title || `Strike: ${e.locationName}`,
        severity: (e.severity.toLowerCase() === 'high' || e.severity.toLowerCase() === 'critical') ? 'critical' : 'high',
      });
    }

    const isVisibleEvent = (event: CountryCoverageEvent): boolean => (
      Number.isFinite(event.timestamp) && event.timestamp >= sevenDaysAgo
    );
    const events = reconcileCountryTimelineIncidents(
      coverageEvents.filter(isVisibleEvent),
      structuredEvents.filter(isVisibleEvent),
    );
    return loadCountryTimeline().then(({ CountryTimeline }) => {
      if (token !== this.timelineMountToken) return;
      this.ctx.countryTimeline = new CountryTimeline(mount);
      this.ctx.countryTimeline.render(events);
    }).catch((error: unknown) => {
      console.warn('[CountryBrief] country timeline failed to load:', error);
    });
  }

  async getCountrySignals(code: string, country: string): Promise<WebsiteCountrySignals> {
    const countryLower = country.toLowerCase();
    const hasGeoShape = hasCountryGeometry(code) || !!CountryIntelManager.COUNTRY_BOUNDS[code];
    // The signal-aggregator chunk is lazy-loaded; if it fails to load we still
    // render the brief from the independent intelligence caches below rather
    // than aborting the whole open. Only the cluster-derived counts degrade.
    let clusters: CountrySignalCluster[] = [];
    let clustersAvailable = false;
    // The aviation read never rejects and does not need the aggregator, so it
    // starts now instead of waiting behind the aggregator chunk.
    const aviationDisruptionsPending = this.countryAviationDisruptions(code, country);
    // Fetch Ukraine sirens on-demand when opening the UA brief so the siren chip
    // works even when the opt-in Ukraine Sirens panel is disabled, bounded to a
    // short deadline so a slow siren endpoint never blocks opening the brief.
    const ukraineAlertsPending = code === 'UA'
      ? import('@/services/ukraine-alerts')
        .then(async ({ fetchUkraineAlerts }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 2_500);
          try {
            return await fetchUkraineAlerts({ signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }
        })
        .catch(() => null)
      : Promise.resolve(null);
    try {
      clusters = (await getSignalAggregator()).getCountryClusters();
      clustersAvailable = true;
    } catch (err) {
      console.warn('[CountryBrief] signal clusters unavailable, degrading:', err);
    }
    const countryCluster = clusters.find(c => c.country === code);
    const globalCluster = clusters.find(c => c.country === 'XX');
    const signalTypeCounts = {
      aisDisruptions: 0,
      satelliteFires: 0,
      radiationAnomalies: 0,
      temporalAnomalies: 0,
    };
    if (countryCluster) {
      for (const s of countryCluster.signals) {
        if (s.type === 'ais_disruption') signalTypeCounts.aisDisruptions++;
        else if (s.type === 'satellite_fire') signalTypeCounts.satelliteFires++;
        else if (s.type === 'radiation_anomaly') signalTypeCounts.radiationAnomalies++;
        else if (s.type === 'temporal_anomaly') signalTypeCounts.temporalAnomalies++;
      }
    }
    const globalTemporalAnomalies = globalCluster
      ? globalCluster.signals.filter((s) => s.type === 'temporal_anomaly').length
      : 0;

    const criticalNews = this.ctx.latestClusters.filter((cluster) => {
      if (!CountryIntelManager.isCountryHeadline(cluster.primaryTitle, country, code)) return false;
      return cluster.isAlert || cluster.threat?.level === 'critical' || cluster.threat?.level === 'high';
    }).length;

    let protests = 0;
    if (this.ctx.intelligenceCache.protests?.events) {
      protests = this.ctx.intelligenceCache.protests.events.filter((e) =>
        e.country?.toLowerCase() === countryLower || (hasGeoShape && this.isInCountry(e.lat, e.lon, code))
      ).length;
    }

    const military = this.getQualifiedMilitaryCounts(code);

    let outages = 0;
    if (this.ctx.intelligenceCache.outages) {
      outages = this.ctx.intelligenceCache.outages.filter((o) => {
        const outageCountry = o.country?.trim();
        if (outageCountry) {
          if (outageCountry.toLowerCase() === countryLower) return true;
          const outageCode = resolveCountryCode(outageCountry);
          if (outageCode) return outageCode === code;
        }
        return hasGeoShape && hasPlottableCoords(o.lat, o.lon) && this.isInCountry(o.lat, o.lon, code);
      }).length;
    }

    let earthquakes = 0;
    if (this.ctx.intelligenceCache.earthquakes) {
      earthquakes = this.ctx.intelligenceCache.earthquakes.filter((eq) => {
        if (hasGeoShape) return this.isInCountry(eq.location?.latitude ?? 0, eq.location?.longitude ?? 0, code);
        return eq.place?.toLowerCase().includes(countryLower);
      }).length;
    }

    const activeStrikes = this.getCountryStrikes(code, hasGeoShape).length;

    const aviationDisruptions = (await aviationDisruptionsPending).length;

    const ciiData = getCountryData(code);
    const isTier1 = !!TIER1_COUNTRIES[code];

    let orefSirens = 0;
    let orefHistory24h = 0;
    if (code === 'IL' && this.ctx.intelligenceCache.orefAlerts) {
      orefSirens = this.ctx.intelligenceCache.orefAlerts.alertCount;
      orefHistory24h = this.ctx.intelligenceCache.orefAlerts.historyCount24h;
    }

    let ukraineSirens: number | null = 0;
    if (code === 'UA') {
      const liveUkraineAlerts = await ukraineAlertsPending;
      if (liveUkraineAlerts) {
        const alertList = Array.isArray(liveUkraineAlerts.alerts) ? liveUkraineAlerts.alerts : [];
        this.ctx.intelligenceCache.ukraineAlerts = {
          alertCount: alertList.length,
          available: Boolean(liveUkraineAlerts.available),
        };
        ukraineSirens = liveUkraineAlerts.available ? alertList.length : null;
      } else {
        ukraineSirens = null;
      }
    }

    let travelAdvisories = 0;
    let travelAdvisoryMaxLevel: string | null = null;
    const advisoryLevelRank: Record<string, number> = { 'do-not-travel': 4, 'reconsider': 3, 'caution': 2, 'normal': 1, 'info': 0 };
    if (this.ctx.intelligenceCache.advisories) {
      const countryAdvisories = this.ctx.intelligenceCache.advisories.filter(a => a.country === code);
      travelAdvisories = countryAdvisories.length;
      for (const a of countryAdvisories) {
        if (a.level && (advisoryLevelRank[a.level] || 0) > (advisoryLevelRank[travelAdvisoryMaxLevel || ''] || 0)) {
          travelAdvisoryMaxLevel = a.level;
        }
      }
    }

    let cyberThreats = 0;
    if (this.ctx.cyberThreatsCache) {
      cyberThreats = this.ctx.cyberThreatsCache.filter((threat) => {
        if (threat.country && threat.country.length === 2) return threat.country.toUpperCase() === code;
        return hasGeoShape && hasPlottableCoords(threat.lat, threat.lon) && this.isInCountry(threat.lat!, threat.lon!, code);
      }).length;
    }

    let thermalEscalations = 0;
    if (this.ctx.intelligenceCache.thermalEscalation) {
      thermalEscalations = this.ctx.intelligenceCache.thermalEscalation.clusters.filter(
        (c) => c.countryCode.toUpperCase() === code && c.status !== 'normal',
      ).length;
    }

    const sanctionsCountry = this.ctx.intelligenceCache.sanctions?.countries.find(
      (c) => c.countryCode.toUpperCase() === code,
    );
    const sanctionsDesignations = sanctionsCountry?.entryCount ?? 0;
    const sanctionsNewDesignations = sanctionsCountry?.newEntryCount ?? 0;

    return {
      criticalNews,
      protests,
      ...military,
      outages,
      aisDisruptions: signalTypeCounts.aisDisruptions,
      satelliteFires: signalTypeCounts.satelliteFires,
      radiationAnomalies: signalTypeCounts.radiationAnomalies,
      temporalAnomalies: clustersAvailable && hasTemporalBaselineSnapshot() ? signalTypeCounts.temporalAnomalies : null,
      globalTemporalAnomalies: clustersAvailable && hasTemporalBaselineSnapshot() ? globalTemporalAnomalies : null,
      cyberThreats,
      earthquakes,
      displacementOutflow: ciiData?.displacementOutflow ?? 0,
      climateStress: ciiData?.climateStress ?? 0,
      conflictEvents: ciiData?.conflicts?.length ?? 0,
      activeStrikes,
      orefSirens,
      ukraineSirens,
      orefHistory24h,
      aviationDisruptions,
      travelAdvisories,
      travelAdvisoryMaxLevel,
      gpsJammingHexes: (ciiData?.gpsJammingHighCount ?? 0) + (ciiData?.gpsJammingMediumCount ?? 0),
      isTier1,
      thermalEscalations,
      sanctionsDesignations,
      sanctionsNewDesignations,
    };
  }

  /**
   * Airport closures and severe or major disruptions in this country. The
   * flight-delay cache is filled only while the Aviation map layer is on, so a
   * brief opened with the layer off reads the same bootstrap snapshot through
   * the aviation service instead of reporting zero. The read is bounded: the
   * brief waits on these signals before it shows.
   */
  private async countryAviationDisruptions(code: string, country: string): Promise<AirportDelayAlert[]> {
    let delays = this.ctx.intelligenceCache.flightDelays;
    if (!delays) {
      try {
        const { fetchFlightDelays } = await import('@/services/aviation');
        delays = await withTimeout(fetchFlightDelays(), AVIATION_SIGNAL_TIMEOUT_MS, 'country-aviation-disruptions');
      } catch (err) {
        console.warn('[CountryBrief] airport disruptions unavailable:', err);
        return [];
      }
    }
    const countryLower = country.toLowerCase();
    const hasGeoShape = hasCountryGeometry(code) || !!CountryIntelManager.COUNTRY_BOUNDS[code];
    return delays.filter(d => isBriefAviationDisruption(d)
      && (hasGeoShape ? this.isInCountry(d.lat, d.lon, code) : d.country?.toLowerCase() === countryLower));
  }

  private newsSeverityRank(item: NewsItem): number {
    const level = item.threat?.level;
    if (level === 'critical') return 5;
    if (level === 'high') return 4;
    if (level === 'medium') return 3;
    if (level === 'low') return 2;
    if (item.isAlert) return 4;
    return 1;
  }

  private async buildSignalDetails(code: string): Promise<CountryDeepDiveSignalDetails | null> {
    const value = await this.loadQualifiedCountrySignals(code);
    return value.details;
  }

  private getQualifiedMilitaryCounts(code: string): Pick<CountrySignalCounts, MilitarySignalField> {
    const owner = this.qualifiedMilitarySummary;
    return owner?.code === code && owner.page === this.ctx.countryBriefPage
      ? owner.signalCounts
      : { militaryFlights: null, militaryFlightsInCountry: null, militaryVessels: null, militaryVesselsInCountry: null };
  }

  private async loadQualifiedCountrySignals(code: string): Promise<QualifiedCountrySignals> {
    const page = this.ctx.countryBriefPage;
    if (!page || !page.isVisible() || page.getCode() !== code) throw new DOMException('Country view changed', 'AbortError');
    const signal = page.signal;
    const country = page.getName() ?? CountryIntelManager.resolveCountryName(code);
    const presentation = this.currentCountryPresentation;
    const revision = presentation?.refreshGeneration;
    if (!this.qualifiedMilitary || this.qualifiedMilitary.code !== code || this.qualifiedMilitary.page !== page || this.qualifiedMilitary.signal !== signal || this.qualifiedMilitary.revision !== revision || this.qualifiedMilitary.presentation !== presentation) {
      if (this.qualifiedSignals?.countryCode !== code) this.qualifiedSignals = null;
      const promise = loadHostCountryMilitaryActivity(this.qualifiedSource, code, country, signal);
      const request = { code, page, signal, presentation, revision, promise };
      this.qualifiedMilitary = request;
      const current = () => this.qualifiedMilitary === request && !signal.aborted && !this.ctx.isDestroyed
        && this.ctx.countryBriefPage === page && page.signal === signal && page.isVisible() && page.getCode() === code
        && this.currentCountryPresentation === presentation && revision === presentation?.refreshGeneration;
      const publish = (summary: CountryDeepDiveMilitarySummary, counts: Pick<CountrySignalCounts, MilitarySignalField>, denied: readonly MilitarySignalField[]) => {
        if (!current()) return;
        const owner = this.qualifiedMilitarySummary;
        const prior = owner?.code === code && owner.page === page ? owner : null;
        const next = { ...counts };
        for (const field of denied) next[field] = null;
        const recovered = recoverCountrySignals(countrySignalsFromMilitary(code, next), prior ? countrySignalsFromMilitary(code, prior.signalCounts) : null, denied);
        const retained = recovered.notes.length > 0;
        const flightDenied = denied.includes('militaryFlights') || denied.includes('militaryFlightsInCountry');
        const vesselDenied = denied.includes('militaryVessels') || denied.includes('militaryVesselsInCountry');
        const foreignFlights = flightDenied ? null : summary.foreignFlights ?? (retained ? prior?.value.foreignFlights ?? null : null);
        const retainCombinedPresence = retained && !denied.length && Object.values(next).every(count => count === null);
        const value = { ...summary,
          ownFlights: flightDenied ? null : summary.ownFlights ?? (retained ? prior?.value.ownFlights ?? null : null),
          foreignFlights,
          nearbyVessels: vesselDenied ? null : summary.nearbyVessels ?? (retained ? prior?.value.nearbyVessels ?? null : null),
          foreignPresence: summary.foreignPresence === true || (foreignFlights ?? 0) > 0 ? true
            : denied.length ? null : summary.foreignPresence ?? (retainCombinedPresence ? prior?.value.foreignPresence ?? null : null),
          coverage: retained || denied.length ? 'partial' as const : summary.coverage,
          coverageNotes: [...new Set([...(summary.coverageNotes ?? []), ...(retained ? prior?.value.coverageNotes ?? [] : []), ...recovered.notes])],
        };
        const signalCounts = { militaryFlights: recovered.signals.militaryFlights, militaryFlightsInCountry: recovered.signals.militaryFlightsInCountry,
          militaryVessels: recovered.signals.militaryVessels, militaryVesselsInCountry: recovered.signals.militaryVesselsInCountry };
        this.qualifiedMilitarySummary = { code, page, value, signalCounts };
        page.updateMilitaryActivity?.(value);
        const latest = page.getSignalCounts?.();
        if (latest) page.updateSignals?.({ ...latest, ...signalCounts }, value.coverageNotes);
      };
      void promise.then(summary => publish(summary, summary.signalCounts, summary.deniedSignalFields), error => {
        publish({ ownFlights: null, foreignFlights: null, nearbyVessels: null, nearestBases: projectCountryMilitaryActivity(code, country, null, null).nearestBases, foreignPresence: null,
          coverage: 'partial', coverageNotes: ['Military observations could not be loaded. Retry or refresh to recover them.'] },
        { militaryFlights: null, militaryFlightsInCountry: null, militaryVessels: null, militaryVesselsInCountry: null },
        error instanceof CountrySectionError && error.state === 'locked' ? ['militaryFlights', 'militaryFlightsInCountry', 'militaryVessels', 'militaryVesselsInCountry'] : []);
      });
    }
    const request = this.qualifiedMilitary;
    const previous = this.qualifiedSignals;
    const { loadQualifiedCountrySignals } = await import('@/services/country-signal-projection');
    signal.throwIfAborted();
    const value = await loadQualifiedCountrySignals(this.qualifiedSource, code, signal, request.promise, previous);
    if (this.qualifiedMilitary === request && !signal.aborted && !this.ctx.isDestroyed && this.ctx.countryBriefPage === page
      && page.signal === signal && page.isVisible() && page.getCode() === code && this.currentCountryPresentation === presentation && revision === presentation?.refreshGeneration) {
      this.qualifiedSignals = value;
    }
    return value;
  }

  selectCountryMilitary(code: string, country: string) {
    const cached = this.ctx.intelligenceCache.military;
    const flightState = cached?.flightDataState;
    const vesselState = cached?.vesselDataState;
    const flights = flightState && flightState.mode !== 'unavailable' ? cached!.flights : null;
    const vessels = vesselState && vesselState.mode !== 'unavailable' ? cached!.vessels : null;
    const flightConfirmed = flightState?.mode === 'live' && !flightState.offline;
    const vesselConfirmed = vesselState?.mode === 'live' && !vesselState.offline && cached?.vesselNegativeEvidenceConfirmed === true;
    const summary = projectCountryMilitaryActivity(code, country, flights, vessels);
    const signalCounts = projectCountryMilitarySignalCounts(code, flights, vessels);
    if (!flightConfirmed) {
      if (summary.ownFlights === 0) summary.ownFlights = null;
      if (summary.foreignFlights === 0) summary.foreignFlights = null;
      if (signalCounts.militaryFlights === 0) signalCounts.militaryFlights = null;
      if (signalCounts.militaryFlightsInCountry === 0) signalCounts.militaryFlightsInCountry = null;
    }
    if (!vesselConfirmed) {
      if (summary.nearbyVessels === 0) summary.nearbyVessels = null;
      if (signalCounts.militaryVessels === 0) signalCounts.militaryVessels = null;
      if (signalCounts.militaryVesselsInCountry === 0) signalCounts.militaryVesselsInCountry = null;
    }
    if (summary.foreignPresence === false && (!flightConfirmed || !vesselConfirmed)) summary.foreignPresence = null;
    const coverageNotes = [flightConfirmed
      ? 'Flight counts use the current supplied sample. Country-empty observations are zero.'
      : flights
        ? 'Flight counts are previous cached observations. A previous empty sample does not confirm current absence.'
        : 'Military flight observations unavailable or unconfirmed. This is not zero activity.',
      ...(cached?.vesselCoverageNotes ?? []),
      ...(vesselConfirmed ? [] : ['Military vessel coverage is partial, unavailable or cached. Positive observations remain supported; current absence is unconfirmed.']),
    ];
    return { signalCounts, summary: { ...summary, coverageNotes, coverage: flightConfirmed && vesselConfirmed ? 'complete' as const : 'partial' as const } };
  }

  private buildMilitarySummary(code: string, _country: string): CountryDeepDiveMilitarySummary {
    return this.qualifiedMilitarySummary?.code === code && this.qualifiedMilitarySummary.page === this.ctx.countryBriefPage ? this.qualifiedMilitarySummary.value : { ownFlights: null, foreignFlights: null, nearbyVessels: null, nearestBases: [], foreignPresence: null, coverage: 'partial', coverageNotes: ['Qualified country military observations are loading.'] };
  }

  private buildEconomicIndicators(
    code: string,
    score: CountryScore | null,
    stock: CountryStockSnapshot | null,
    imfBundle?: ImfCountryBundle | null,
  ): CountryDeepDiveEconomicIndicator[] {
    const indicators: CountryDeepDiveEconomicIndicator[] = [];

    if (stock?.available) {
      const weekly = Number.parseFloat(stock.weekChangePercent);
      const weeklyTrend = Number.isFinite(weekly)
        ? weekly > 0 ? 'up' : weekly < 0 ? 'down' : 'flat'
        : 'flat';
      indicators.push({
        label: 'Stock Index',
        value: `${stock.indexName}: ${stock.price} ${stock.currency}`,
        trend: weeklyTrend,
        source: 'Market Service',
      });
      indicators.push({
        label: 'Weekly Momentum',
        value: `${weekly >= 0 ? '+' : ''}${stock.weekChangePercent}%`,
        trend: weeklyTrend,
      });
    }

    if (score) {
      const trend = score.trend === 'rising'
        ? 'up'
        : score.trend === 'falling'
          ? 'down'
          : 'flat';
      indicators.push({
        label: 'Instability Regime',
        value: `${score.score}/100 (${score.level})`,
        trend,
        source: 'Country Instability Index',
      });
    }

    const countryData = getCountryData(code);
    if (countryData?.displacementOutflow && countryData.displacementOutflow > 0) {
      const displaced = countryData.displacementOutflow >= 1_000_000
        ? `${(countryData.displacementOutflow / 1_000_000).toFixed(1)}M`
        : `${Math.round(countryData.displacementOutflow / 1000)}K`;
      indicators.push({
        label: 'Displacement Outflow',
        value: displaced,
        trend: 'up',
        source: 'UN-style displacement feed',
      });
    }

    // IMF WEO indicators (issue #3027): real GDP growth, inflation,
    // unemployment, GDP/capita. Appended after the live signals so that
    // markets-driven rows take priority on the limited card surface.
    if (imfBundle) {
      for (const ind of buildImfEconomicIndicators(imfBundle)) {
        indicators.push(ind);
      }
    }

    return indicators.slice(0, 6);
  }

  async openCountryStory(code: string, name: string): Promise<void> {
    if (!dataFreshness.hasSufficientData() || this.ctx.latestClusters.length === 0) {
      this.showToast('Data still loading — try again in a moment');
      return;
    }
    const posturePanel = this.ctx.panels['strategic-posture'] as StrategicPosturePanel | undefined;
    const postures = posturePanel?.getPostures() || [];
    // getCountrySignals waits on the aggregator chunk too, but it also starts
    // the aviation read; awaiting both together lets that read overlap.
    const [aggregator, countrySignals] = await Promise.all([
      getSignalAggregator(),
      this.getCountrySignals(code, name),
    ]);
    const signals = { ...countrySignals, ...this.selectCountryMilitary(code, name).signalCounts };
    const cluster = aggregator.getCountryClusters().find(c => c.country === code);
    const regional = aggregator.getRegionalConvergence().filter(r => r.countries.includes(code));
    const convergence = cluster ? {
      score: cluster.convergenceScore,
      signalTypes: [...cluster.signalTypes],
      regionalDescriptions: regional.map(r => r.description),
    } : null;
    const data = collectStoryData(code, name, this.ctx.latestClusters, postures, this.ctx.latestPredictions, signals, convergence);
    // await (not void) so a chunk-load failure rejects openCountryStory's promise and
    // reaches the caller's existing .catch() toast handler (country-intel.ts:205).
    const { openStoryModal } = await import('@/components/StoryModal');
    openStoryModal(data);
  }

  showToast(msg: string): void {
    showGlobalToast(msg, 3000);
  }

  private getCountryStrikes(code: string, hasGeoShape: boolean): typeof this.ctx.intelligenceCache.iranEvents & object {
    if (!IRAN_ATTACKS_ENABLED) return [];
    if (!this.ctx.intelligenceCache.iranEvents) return [];
    const seen = new Set<string>();
    return this.ctx.intelligenceCache.iranEvents.filter(e => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return hasGeoShape && this.isInCountry(e.latitude, e.longitude, code);
    });
  }

  private isInCountry(lat: number, lon: number, code: string): boolean {
    return isCountryActivityCoordinate(lat, lon, code);
  }

  static COUNTRY_BOUNDS = COUNTRY_ACTIVITY_BOUNDS;

  // The alias table and the matching rules moved to
  // shared/country-headline-match.ts (#7526) so the country-coverage RPC can
  // match headlines the way this panel does — server/ may not import src/app/.
  // These stay as static delegates so no call site changed.
  static readonly COUNTRY_ALIASES: Record<string, string[]> = COUNTRY_ALIASES;

  static escapeRegExp(value: string): string {
    return escapeRegExp(value);
  }

  static countryTermIndex(text: string, term: string): number {
    return countryTermIndex(text, term);
  }

  static firstMentionPosition(text: string, terms: string[]): number {
    return firstMentionPosition(text, terms);
  }

  static getOtherCountryTerms(code: string): string[] {
    return getOtherCountryTerms(code);
  }

  static isCountryHeadline(title: string, country: string, code: string): boolean {
    return isCountryHeadline(title, country, code);
  }

  static isCountryMentioned(title: string, country: string, code: string): boolean {
    return isCountryMentioned(title, country, code);
  }

  static getCountryHeadlineNames(country: string, code: string): string[] {
    return getCountryHeadlineNames(country, code);
  }

  static getCountryHeadlineContextTerms(code: string): string[] {
    return getCountryHeadlineContextTerms(code);
  }

  static resolveCountryName(code: string): string {
    if (TIER1_COUNTRIES[code]) return TIER1_COUNTRIES[code];

    try {
      const displayNamesCtor = (Intl as unknown as { DisplayNames?: IntlDisplayNamesCtor }).DisplayNames;
      if (!displayNamesCtor) return code;
      const displayNames = new displayNamesCtor(['en'], { type: 'region' });
      const resolved = displayNames.of(code);
      if (resolved && resolved.toUpperCase() !== code) return resolved;
    } catch {
      // Intl.DisplayNames unavailable in older runtimes.
    }

    return code;
  }

  static getCountrySearchTerms(country: string, code: string): string[] {
    return getCountrySearchTerms(country, code);
  }

  static toFlagEmoji(code: string): string {
    return toFlagEmoji(code, '🏳️');
  }
}
