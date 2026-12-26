import type { ListPipelinesResponse, ListStorageFacilitiesResponse, ListFuelShortagesResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';
import type { CountryBriefSource } from '@/services/country-brief-source';
import type { BriefTopic } from '../../shared/country-brief-sections';
import type { CountrySignalCounts } from '@/types';
import {
  PERSPECTIVE_LABEL_CAVEAT,
  composeProvenanceSummary,
  declaredSourceTier,
  describePropagandaBadge,
  getProvenanceFacts,
  getSourcePropagandaRisk,
  getSourceTier,
  getSourceTierBadgeTitle,
  getSourceType,
} from '@/config/source-provenance';
import { getCountryCentroid, ME_STRIKE_BOUNDS } from '@/services/country-geometry';
import { effectivePubDateMs } from '@/services/feed-date';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { SupplyChainServiceClient } from '@/services/generated-rpc-clients';
import type { CountryScore } from '@/services/country-instability';
import { getCurrentLanguageTag, getLocale, t } from '@/services/i18n';
import type { ReservoirLevel } from '@/services/climate';
import { reservoirCard, reservoirSummaryLine, sortReservoirCards } from './reservoir-card';
import type { ReservoirNextPass } from '@/services/orbital/reservoir-next-pass-expiry';
import { STRATEGIC_RESERVOIR_SITES } from '@/services/climate/reservoir-context';
import { itemAttribution } from './news/source-provenance';
import { CountryHistory } from './CountryHistory';
import { CountryIntelMemory } from './CountryIntelMemory';
import { getCountryInfrastructure } from '@/services/related-assets';
import type { PredictionMarket } from '@/services/prediction';
import type { AssetType, NewsItem, RelatedAsset } from '@/types';
import { validateUrl, escapeHtml } from '@/utils/sanitize';
import { chokepointScoreEvidence, computeAlternativeSuppliers, type EnrichedExporter } from '@/utils/supplier-route-risk';
import { formatIntelBrief, renderBriefEvidenceFooter, type IntelBriefEvidence } from '@/utils/format-intel-brief';
import { collectBriefSources, renderBriefSourcesFooter, type BriefSource } from '@/utils/brief-sources';
import { getCSSColor, isMobileDevice, showToast } from '@/utils';
import { toFlagEmoji } from '@/utils/country-flag';
import { PARTNER_MIRROR_LABEL, PARTNER_MIRROR_NOTE } from '@/utils/decision-brief';
import { PORTS } from '@/config/ports';
import { getChokepointRoutes } from '@/config/trade-routes';
import { STRATEGIC_WATERWAYS } from '@/config/geo';
import { hasPremiumAccess, readClientEntitlementBelief, readPremiumAccessGrant } from '@/services/panel-gating';
import { getAuthState } from '@/services/auth-state';
import { trackGateHit } from '@/services/analytics';
import { fetchBypassOptions, fetchChokepointStatus } from '@/services/supply-chain';
import { haversineDistanceKm } from '@/services/related-assets';
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import type {
  CountryBriefPanel,
  CountryTariffTrendsData,
  CountryIntelData,
  StockIndexData,
  CountryDeepDiveSignalDetails,
  CountryDeepDiveSignalItem,
  CountryDeepDiveMilitarySummary,
  CountryDeepDiveEconomicIndicator,
  ChinaCountrySummaryData,
  ChinaCountrySummaryGroup,
  ChinaCountrySummaryGroupId,
  CountryFactsData,
  CountryEnergyProfileData,
  CountryPortActivityData,
} from './CountryBriefPanel';
import type {
  GetCountryChokepointIndexResponse,
  SectorExposureSummary,
  CountryProductsResponse,
  CountryProduct,
  MultiSectorShockResponse,
  MultiSectorShock,
  GetCountryVulnerabilitiesResponse,
  CommodityVulnerability,
  VulnerabilityInput,
} from '@/services/supply-chain';
import { CHINA_DECISION_SIGNAL_GROUP_IDS } from '../../shared/china-decision-signals';
import { formatChinaSignalText } from './china-signal-labels';
import { fetchMultiSectorCostShock, HS2_SHORT_LABELS } from '@/services/supply-chain';
import type { MapContainer } from './MapContainer';
import { dedupeHeadlines, LINK_SHARING_FEEDS } from './CountryDeepDivePanel-news-utils';
import { assessCorroboration, corroborationFlag, evidenceFromCluster, publisherRoster } from '@/utils/corroboration-flag';
import { describePublisherRoster, renderPublisherRosterElement } from './news/publisher-roster';
import { decodeHtmlEntities } from '@/utils/html-entities';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';
import { renderFollowButton } from '@/utils/follow-button';
import { renderNotifyCountryLink } from '@/utils/notify-country-link';
import { createCountryBriefSoftWall } from './CountryBriefSoftWall';
import { ASSUMED_ROUTE_BASIS, MEASURED_LNG_BASIS, SUPPORTED_GAS_MODEL_BASES, lngSharePct, lngWindowLabel } from '@/utils/gas-model-basis';
import { countryEvidenceMarkdownArtifact } from '@/utils/export';
import { attemptWebCountryDownload, countryDownloadMessage, type CountryTextDownload } from '@/utils/country-text-download';
import type { CountryEvidenceBundleInput } from '@/utils/export';
import { ciiBandForLevel } from './CountryDeepDivePanel-cii';
import { renderDefenseIndustrialSection } from './CountryDeepDivePanel-defense-industrial';
import { renderDemographicsCapabilitySection } from './CountryDeepDivePanel-demographics-capability';
import { renderFiveFactorScorecardSection } from './CountryDeepDivePanel-five-factor-scorecard';
import { combineAbortSignals } from '@/services/timeout-signal';
import { CountrySectionError } from '@/services/country-brief-error';
import { NO2_ACTIVITY_COLORS, NO2_ACTIVITY_EXCLUSION_LABELS, NO2_ACTIVITY_STATE_LABELS, formatNo2Change } from '@/components/map/no2-activity-style';
import type { No2CountryReading } from '@/services/economic/no2-activity';
import { BRIEF_SECTIONS, CountryBriefPresentation, briefSectionState, summarizeCountryBrief, type BriefSection, type BriefSectionId } from './country-brief-presentation';

const DEPENDENCY_FLAG_LABELS: Record<string, { text: string; cls: string }> = {
  DEPENDENCY_FLAG_SINGLE_SOURCE_CRITICAL:   { text: 'Single Source',   cls: 'cdp-dep-critical' },
  DEPENDENCY_FLAG_SINGLE_CORRIDOR_CRITICAL: { text: 'Single Corridor', cls: 'cdp-dep-critical' },
  DEPENDENCY_FLAG_COMPOUND_RISK:            { text: 'Compound Risk',   cls: 'cdp-dep-compound' },
  DEPENDENCY_FLAG_DIVERSIFIABLE:            { text: 'Diversifiable',   cls: 'cdp-dep-ok' },
};
import { toApiUrl } from '@/services/runtime';
import { premiumFetch } from '@/services/premium-fetch';
import type { ComputeEnergyShockScenarioResponse, CrudeShareBaseline, ImageryChangeContext, ProductImpact, RegionalEnergyFeed } from '@/generated/client/worldmonitor/intelligence/v1/service_client';
import { IMAGERY_CONTEXT_EXCLUSION, IMAGERY_CONTEXT_METHODOLOGY_HREF, imageryChangeSummary } from './_risk-imagery-context';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { renderCollapseIconSvg, renderExpandIconSvg } from '@/utils/ui-icons';
import { confirmShareLinkCopied, createShareLinkButton } from './share-link-button';
import { copyText } from '@/utils/copy-text';
import { overlayHistory, type OverlayCloseOrigin } from '@/utils/overlay-history';
import type { GetDefenseIndustrialBaseResponse } from '@/generated/client/worldmonitor/military/v1/service_client';
import { regionalFeedStatusNote, regionalFeedTitle, regionalLatestPeriod, regionalSeriesRows } from './regional-energy-presentation';
import { closestEventTarget, getEventElement } from '@/utils/event-element';


type ThreatLevel = 'critical' | 'high' | 'medium' | 'low' | 'info';
type TrendDirection = 'up' | 'down' | 'flat';

const INFRA_TYPES: AssetType[] = ['pipeline', 'cable', 'datacenter', 'base', 'nuclear'];

const INFRA_ICONS: Record<AssetType, string> = {
  pipeline: '🛢️',
  cable: '🌐',
  datacenter: '🖥️',
  base: '🛡️',
  nuclear: '☢️',
};

const SEVERITY_ORDER: Record<ThreatLevel, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

// Clamp long disruption shortDescriptions when rendered in the compact
// CountryDeepDive Atlas row. Some registry entries (OFAC designations,
// multi-clause sanctions summaries) run 100–200 chars; without a clamp
// they overflow the row. 80 chars is a balance between scannability and
// information density; full detail stays accessible by clicking through
// to the asset drawer.
const DISRUPTION_LABEL_MAX_LEN = 80;

function isHtmlBody(body: unknown): boolean {
  return typeof body === 'string' && /^\s*</.test(body);
}

function truncateDisruptionLabel(eventType: string, shortDescription: string): string {
  const base = `${eventType} — ${shortDescription}`;
  if (base.length <= DISRUPTION_LABEL_MAX_LEN) return base;
  return base.slice(0, DISRUPTION_LABEL_MAX_LEN - 1) + '…';
}

export class CountryDeepDivePanel implements CountryBriefPanel {
  private panel: HTMLElement;
  private content: HTMLElement;
  private closeButton: HTMLButtonElement;
  private currentCode: string | null = null;
  private currentName: string | null = null;
  private currentScore: CountryScore | null = null;
  private currentSignals: CountrySignalCounts | null = null;
  private signalCoverageNotes: readonly string[] = [];
  private currentSignalDetails: CountryDeepDiveSignalDetails | 'unavailable' | null = null;
  private qualifiedCountrySignals: import('../../shared/country-signal-observations').QualifiedCountrySignals | null = null;
  private currentBrief: string | null = null;
  private currentBriefGeneratedAt: string | number | null = null;
  private currentBriefCached: boolean | null = null;
  private currentBriefIsSignalRows = false;
  private historyRegistered = false;
  private currentHeadlines: NewsItem[] = [];
  private isMaximizedState = false;
  private onCloseCallback?: () => void;
  private onStateChangeCallback?: (state: { visible: boolean; maximized: boolean }) => void;
  private map: MapContainer | null;
  private abortController: AbortController = new AbortController();
  private lastFocusedElement: HTMLElement | null = null;
  private economicIndicators: CountryDeepDiveEconomicIndicator[] = [];
  private infrastructureByType = new Map<AssetType, RelatedAsset[]>();
  private maximizeButton: HTMLButtonElement | null = null;
  private currentHeadlineCount = 0;
  private presentation: CountryBriefPresentation | null = null;
  private sections: BriefSection[] = [];
  private outputClose: (() => void) | null = null;
  private atlasRevision = 0;
  private hostedAtlasRead: Promise<void> = Promise.resolve();
  private hostedResilienceRead: Promise<unknown> = Promise.resolve();
  private hostedAtlasBody: HTMLElement | null = null;
  private hostedAtlas: { code: string; signal: AbortSignal; pipelines?: ListPipelinesResponse; facilities?: ListStorageFacilitiesResponse; shortages?: ListFuelShortagesResponse } | null = null;
  private atlasSelection: { type: 'pipeline' | 'storage' | 'shortage'; id: string } | null = null;
  private outputRequestSignal: AbortSignal | null = null;
  private signalsBody: HTMLElement | null = null;
  private signalBreakdownBody: HTMLElement | null = null;
  private signalRecentBody: HTMLElement | null = null;
  private newsBody: HTMLElement | null = null;
  private militaryBody: HTMLElement | null = null;
  private defenseIndustrialBody: HTMLElement | null = null;
  private defenseIndustrialFailure: { state: 'locked' | 'unavailable'; reason: string } | null = null;
  private currentMilitarySummary: CountryDeepDiveMilitarySummary | null = null;
  private currentDefenseIndustrial: GetDefenseIndustrialBaseResponse | null = null;
  private infrastructureBody: HTMLElement | null = null;
  private economicBody: HTMLElement | null = null;
  private chinaSummaryBody: HTMLElement | null = null;
  private housingBody: HTMLElement | null = null;
  private marketsBody: HTMLElement | null = null;
  private briefBody: HTMLElement | null = null;
  private briefHeadlines: HTMLElement | null = null;
  private timelineBody: HTMLElement | null = null;
  private intelMemoryBody: HTMLElement | null = null;
  private shockScenarioWidget: HTMLElement | null = null;
  private intelMemory: CountryIntelMemory | null = null;
  private intelMemorySignalCleanup: (() => void) | null = null;
  private scoreCard: HTMLElement | null = null;
  private factsBody: HTMLElement | null = null;
  private resilienceWidget: import('@/components/ResilienceWidget').ResilienceWidget | null = null;
  private pendingResilienceEnergyMix: CountryEnergyProfileData | null = null;
  private reservoirContext: { code: string; reservoirs: ReservoirLevel[] } | null = null;
  private reservoirContextEl: HTMLElement | null = null;
  private reservoirNextPasses: Map<string, ReservoirNextPass> | null = null;
  private reservoirNextPassesInFlight = false;
  private resilienceWidgetRequestId = 0;
  private foodStocksRequestId = 0;
  private foodStocksBody: HTMLElement | null = null;
  private demographicsBody: HTMLElement | null = null;
  private demographicsCapabilityRequestId = 0;
  private fiveFactorScorecardRequestId = 0;
  private fiveFactorScorecardAbortController: AbortController | null = null;
  private fiveFactorScorecardBody: HTMLElement | null = null;
  private energyBody: HTMLElement | null = null;
  private maritimeBody: HTMLElement | null = null;
  private tradeExposureBody: HTMLElement | null = null;
  private selectedSectorHs2: string | null = null;
  private sectorBypassAbort: AbortController | null = null;
  private cachedTradeExposureData: GetCountryChokepointIndexResponse | null = null;
  private cachedSectors: SectorExposureSummary[] = [];
  private productImportsBody: HTMLElement | null = null;
  private commodityVulnerabilityBody: HTMLElement | null = null;
  private debtBody: HTMLElement | null = null;
  private sanctionsBody: HTMLElement | null = null;
  private readonly imageryContext = this.el('div', 'cdp-imagery-context');
  private no2ActivityBody: HTMLElement | null = null;
  private comtradeBody: HTMLElement | null = null;
  private tariffBody: HTMLElement | null = null;
  // ── Phase 5: Multi-sector Cost Shock Calculator ─────────────────────────
  private costShockCalcBody: HTMLElement | null = null;
  private costShockCalcTable: HTMLElement | null = null;
  private costShockCalcDurationLabel: HTMLElement | null = null;
  private costShockCalcTotalLabel: HTMLElement | null = null;
  private costShockCalcPrimaryChokepoint: string | null = null;
  private costShockCalcClosureDays = 30;
  private costShockCalcResultDays: number | null = null;
  private costShockCalcStatus: HTMLElement | null = null;
  private costShockCalcAbort: AbortController | null = null;
  private costShockCalcDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  // Holds the teardown returned by the FollowButton's `attach()` mounted
  // in the title row. The skeleton is rebuilt every `show()` call (via
  // `resetPanelContent` → `renderSkeleton`), and the panel itself is
  // long-lived (singleton on `document.body`), so this teardown must
  // fire BEFORE the skeleton is wiped and on `hide()`.
  private followButtonTeardown: (() => void) | null = null;
  // Sibling teardown for the U8 "Notify me about this country" sub-action
  // mounted alongside the FollowButton. Same lifecycle constraints.
  private notifyLinkTeardown: (() => void) | null = null;
  private softWallAuthUnsub: (() => void) | null = null;

  private readonly handleGlobalKeydown = (event: KeyboardEvent): void => {
    if (!this.panel.classList.contains('active')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.outputClose) {
        this.outputClose();
        return;
      }
      if (this.isMaximizedState) {
        this.minimize();
      } else {
        this.hide();
      }
      return;
    }
    if (event.key !== 'Tab') return;

    const focusable = this.getFocusableElements();
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;

    const current = document.activeElement as HTMLElement | null;
    if (event.shiftKey && current === first) {
      event.preventDefault();
      last.focus();
      return;
    }
    if (!event.shiftKey && current === last) {
      event.preventDefault();
      first.focus();
    }
  };

  constructor(map: MapContainer | null = null, private readonly source?: CountryBriefSource, private readonly downloadText: CountryTextDownload = attemptWebCountryDownload) {
    this.map = map;
    this.panel = this.getOrCreatePanel();

    const content = this.panel.querySelector<HTMLElement>('#deep-dive-content');
    const closeButton = this.panel.querySelector<HTMLButtonElement>('#deep-dive-close');
    if (!content || !closeButton) {
      throw new Error('Country deep-dive panel structure is invalid');
    }
    this.content = content;
    this.closeButton = closeButton;

    this.closeButton.addEventListener('click', () => this.hide());

    this.panel.addEventListener('click', (e) => {
      if (this.isMaximizedState && (e.target === this.panel || e.target === this.content.parentElement)) {
        this.minimize();
      }
    });
  }

  private canRequestPremium(): boolean {
    return typeof this.source?.canRequestPremium === 'function'
      ? this.source.canRequestPremium()
      : hasPremiumAccess(getAuthState());
  }

  public selectTopic(topic: BriefTopic): void {
    this.presentation?.selectTopic(topic);
  }

  public setSectionFailure(id: BriefSectionId, state: 'locked' | 'unavailable', reason: string): void {
    if (id === 'military') {
      this.defenseIndustrialFailure = { state, reason };
      if (state === 'locked') this.currentDefenseIndustrial = null;
      this.renderDefenseIndustrialBase();
      return;
    }
    const section = this.sections.find(section => section.id === id);
    if (!section) return;
    if (id === 'intelMemory') this.destroyIntelMemory();
    if (state === 'locked') {
      this.setSectionCoverage(id, []);
      this.outputClose?.();
      if (id === 'trade') { this.cachedTradeExposureData = null; this.cachedSectors = []; }
    }
    const { card } = section;
    const body = id === 'energy' && this.hostedAtlasBody ? this.energyBody! : section.body;
    const notice = state === 'locked' ? this.makeProLocked(reason) : this.makeEmpty(reason);
    notice.dataset.briefState = state;
    if (id === 'signals' && state === 'unavailable' && this.signalBreakdownBody && this.signalRecentBody) {
      this.currentSignalDetails = 'unavailable';
      this.signalBreakdownBody.replaceChildren(notice);
      this.signalRecentBody.replaceChildren();
      return;
    }
    body.querySelector('.cdp-refresh-failure')?.remove();
    const previous = briefSectionState({ id, title: '', card, body });
    if (state === 'unavailable' && previous === 'ready') {
      notice.textContent = `${reason} Previously loaded observations remain visible.`;
      notice.classList.add('cdp-refresh-failure');
      body.append(notice);
    } else body.replaceChildren(notice);
  }

  public setMap(map: MapContainer | null): void {
    this.map = map;
  }

  public setSectionCoverage(id: BriefSectionId, missing: string[]): void {
    const section = this.sections.find(section => section.id === id);
    if (!section) return;
    section.card.querySelector('.cdp-section-coverage')?.remove();
    section.card.dataset.briefCoverage = missing.length ? 'partial' : 'complete';
    if (!missing.length) return;
    const labels: Record<string, string> = {
      imfMacro: 'inflation and fiscal indicators', imfGrowth: 'growth and GDP',
      imfLabor: 'employment', imfExternal: 'external trade',
      bisDsr: 'household debt service', bisPropertyResidential: 'residential property',
      bisPropertyCommercial: 'commercial property',
    };
    const notice = this.el('div', 'cdp-empty cdp-section-coverage', `Partial coverage. Unavailable data: ${missing.map(key => labels[key] ?? 'additional measurements').join(', ')}. Available measurements remain visible.`);
    notice.setAttribute('role', 'status');
    section.card.append(notice);
  }

  public get signal(): AbortSignal {
    return this.abortController.signal;
  }

  public showLoading(): void {
    const focusWasInside = this.panel.contains(document.activeElement);
    this.currentCode = '__loading__';
    this.currentName = null;
    this.renderLoading();
    this.keepFocusInside(focusWasInside);
    this.open();
  }

  public showGeoError(onRetry: () => void): void {
    this.currentCode = '__error__';
    this.currentName = null;
    this.resetPanelContent();

    const wrapper = this.el('div', 'cdp-geo-error');
    wrapper.append(
      this.el('div', 'cdp-geo-error-icon', '\u26A0\uFE0F'),
      this.el('div', 'cdp-geo-error-msg', t('countryBrief.geocodeFailed')),
    );

    const actions = this.el('div', 'cdp-geo-error-actions');

    const retryBtn = this.el('button', 'cdp-geo-error-retry', t('countryBrief.retryBtn')) as HTMLButtonElement;
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => onRetry(), { once: true });

    const closeBtn = this.el('button', 'cdp-geo-error-close', t('countryBrief.closeBtn')) as HTMLButtonElement;
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => this.hide(), { once: true });

    actions.append(retryBtn, closeBtn);
    wrapper.append(actions);
    this.content.append(wrapper);
  }

  public show(country: string, code: string, score: CountryScore | null, signals: CountrySignalCounts | null): void {
    const focusWasInside = this.panel.contains(document.activeElement);
    this.qualifiedCountrySignals = null;
    this.abortController.abort();
    this.abortController = new AbortController();
    this.currentCode = code;
    this.currentName = country;
    this.currentScore = score;
    this.currentSignals = signals;
    this.signalCoverageNotes = [];
    this.currentBrief = null;
    this.currentBriefGeneratedAt = null;
    this.currentBriefCached = null;
    this.currentBriefIsSignalRows = false;
    this.currentHeadlines = [];
    this.currentHeadlineCount = 0;
    this.economicIndicators = [];
    this.infrastructureByType.clear();
    try {
      this.renderSkeleton(country, code, score, signals);
    } catch (error) {
      this.recoverFailedOpen();
      throw error;
    }
    if (this.source?.mode === 'host') this.renderAtlasExposure(true);
    this.content.scrollTop = 0;
    this.keepFocusInside(focusWasInside);
    // open() reports only a closed-to-open change. Opened by showLoading(),
    // the panel now has its real country, so report that too.
    if (!this.open()) this.onStateChangeCallback?.({ visible: true, maximized: this.isMaximizedState });
  }

  public hide(origin: OverlayCloseOrigin = 'control'): void {
    this.outputClose?.();
    this.presentation?.destroy();
    if (origin === 'control' && this.historyRegistered) overlayHistory.close('deep-dive');
    this.historyRegistered = false;
    this.destroyResilienceWidget();
    this.destroyIntelMemory();
    this.foodStocksRequestId += 1;
    this.demographicsCapabilityRequestId += 1;
    this.tearDownFiveFactorScorecard();
    this.tearDownFollowButton();
    if (this.isMaximizedState) {
      this.isMaximizedState = false;
      this.panel.classList.remove('maximized');
      if (this.maximizeButton) {
        setTrustedHtml(this.maximizeButton, trustedHtml(renderExpandIconSvg(16), 'country deep dive maximize icon'));
      }
    }
    this.abortController.abort();
    this.close();
    this.currentCode = null;
    this.currentName = null;
    this.currentScore = null;
    this.currentSignals = null;
    this.signalCoverageNotes = [];
    this.currentBrief = null;
    this.currentBriefGeneratedAt = null;
    this.currentBriefCached = null;
    this.currentHeadlines = [];
    this.onCloseCallback?.();
    this.onStateChangeCallback?.({ visible: false, maximized: false });
  }

  public onClose(cb: () => void): void {
    this.onCloseCallback = cb;
  }

  public onStateChange(cb: (state: { visible: boolean; maximized: boolean }) => void): void {
    this.onStateChangeCallback = cb;
  }

  public maximize(): void {
    if (this.isMaximizedState) return;
    this.isMaximizedState = true;
    this.panel.classList.add('maximized');
    if (this.maximizeButton) {
      setTrustedHtml(this.maximizeButton, trustedHtml(renderCollapseIconSvg(16), 'country deep dive minimize icon'));
    }
    this.onStateChangeCallback?.({ visible: true, maximized: true });
  }

  public minimize(): void {
    if (!this.isMaximizedState) return;
    this.isMaximizedState = false;
    this.panel.classList.remove('maximized');
    if (this.maximizeButton) {
      setTrustedHtml(this.maximizeButton, trustedHtml(renderExpandIconSvg(16), 'country deep dive maximize icon'));
    }
    this.onStateChangeCallback?.({ visible: true, maximized: false });
  }

  public getIsMaximized(): boolean {
    return this.isMaximizedState;
  }

  public isVisible(): boolean {
    return this.panel.classList.contains('active');
  }

  public getCode(): string | null {
    return this.currentCode;
  }

  public getName(): string | null {
    return this.currentName;
  }

  public getTimelineMount(): HTMLElement | null {
    return this.timelineBody;
  }

  public getSignalCounts(): CountrySignalCounts | null {
    return this.currentSignals ? { ...this.currentSignals } : null;
  }

  public updateSignals(signals: CountrySignalCounts, notes: readonly string[] = []): void {
    this.currentSignals = signals;
    this.signalCoverageNotes = notes.slice(0, 12).map(note => note.slice(0, 1600));
    this.renderInitialSignals(signals);
    const liveValues = Object.entries(signals).filter(([key]) => key !== 'isTier1').map(([, value]) => value);
    const partial = liveValues.some(value => value === null);
    if (partial) {
      const notice = this.el('p', 'cdp-economic-source', 'Signal coverage is partial. Unavailable inputs are not evidence of zero activity.');
      if (liveValues.every(value => value === null)) notice.dataset.briefState = 'unavailable';
      this.signalsBody?.prepend(notice);
    }
    for (const note of notes) this.signalsBody?.append(this.el('p', 'cdp-economic-source', note));
    const section = this.sections.find(section => section.id === 'signals');
    if (section) section.card.dataset.briefCoverage = partial ? 'partial' : 'complete';
  }

  public updateSignalDetails(details: CountryDeepDiveSignalDetails): void {
    this.currentSignalDetails = details;
    if (!this.signalBreakdownBody || !this.signalRecentBody) return;
    this.renderSignalBreakdown(details);
    this.renderRecentSignals(details.recentHigh);
  }

  public getQualifiedCountrySignals() { return this.qualifiedCountrySignals; }

  public clearQualifiedCountrySignals(): void {
    this.qualifiedCountrySignals = null;
    this.currentSignalDetails = 'unavailable';
    this.signalBreakdownBody?.replaceChildren(this.makeEmpty('Qualified country observations are unavailable.'));
    this.signalRecentBody?.replaceChildren();
    this.signalsBody?.querySelector('.cdp-qualified-coverage')?.remove();
    this.signalsBody?.querySelector('.cdp-imagery-evidence')?.remove();
    this.signalsBody?.querySelector('.cdp-water-evidence')?.remove();
  }

  public updateQualifiedCountrySignals(value: import('../../shared/country-signal-observations').QualifiedCountrySignals): void {
    if (value.countryCode !== this.currentCode || this.signal.aborted) return;
    this.qualifiedCountrySignals = value;
    if (value.details) this.updateSignalDetails(value.details);
    else {
      this.currentSignalDetails = 'unavailable';
      this.signalBreakdownBody?.replaceChildren(this.makeEmpty('Qualified country observations are unavailable. This is not zero activity.'));
      this.signalRecentBody?.replaceChildren();
    }
    for (const stale of this.signalsBody?.querySelectorAll('.cdp-qualified-coverage, .cdp-imagery-evidence, .cdp-water-evidence, .cdp-signals-footer') ?? []) stale.remove();
    const imagery = this.buildImageryEvidence(value.families.find(family => family.family === 'imagery'));
    if (imagery) this.signalsBody?.append(imagery);
    const water = this.buildWaterEvidence(value.families.find(family => family.family === 'water'));
    if (water) this.signalsBody?.append(water);
    this.signalsBody?.append(this.buildSourcesDisclosure(value.families), this.el('p', 'cdp-economic-source cdp-signals-footer', t('components.countryBrief.sources.footer')));
  }

  // "Sources and windows": one row per family with its state, source and fetch time; closed by default.
  private buildSourcesDisclosure(families: import('../../shared/country-signal-observations').CountrySignalOutcome[]): HTMLElement {
    const box = document.createElement('details');
    box.className = 'cdp-qualified-coverage cdp-sources';
    const summary = document.createElement('summary');
    summary.className = 'cdp-sources-summary';
    summary.textContent = t('components.countryBrief.sources.summary', { count: families.length });
    box.append(summary, this.el('p', 'cdp-sources-note', t('components.countryBrief.sources.note')));
    for (const family of families) {
      const row = this.el('div', 'cdp-sources-row');
      row.dataset.family = family.family;
      // snapshotAt is when WorldMonitor fetched the source (imagery: when its rollup was computed), not when anything was measured.
      const timeLabel = family.family === 'imagery' ? 'Computed' : 'Fetched';
      const time = family.snapshotAt ? `${timeLabel} ${family.snapshotAt.slice(0, 16).replace('T', ' ')} UTC` : `${timeLabel}: unknown`;
      row.append(
        this.el('span', 'cdp-sources-family', family.family),
        this.el('span', `cdp-sources-pill cdp-sources-pill-${family.state}`, `${family.state}${family.partial ? ' · partial' : ''}`),
        this.el('span', 'cdp-sources-time', time),
        this.el('span', 'cdp-sources-source', family.attribution),
      );
      const sampling = family.sampledRows === null ? '' : `Included source rows: ${family.sampledRows}; omitted by local bounds: ${family.omittedRows ?? 'unknown'}`;
      const upstream = family.sampleBeforeCountryFilter ? 'The upstream sample was selected before country filtering' : '';
      const detail = [family.scope, family.observationWindow, sampling, upstream, family.reason].filter(Boolean).join('. ');
      if (detail) row.append(this.el('span', 'cdp-sources-detail', detail));
      box.append(row);
    }
    return box;
  }

  private buildImageryEvidence(family: import('../../shared/country-signal-observations').CountrySignalOutcome | undefined): HTMLElement | null {
    if (family?.state !== 'observed') return null;
    const block = this.el('div', 'cdp-imagery-evidence');
    block.append(this.el('div', 'cdp-imagery-title', 'Satellite imagery'));
    if (family.observations.length === 0) block.append(this.makeEmpty('No confirmed imagery statistics changes at this country\'s watched sites.'));
    for (const row of family.observations) {
      const item = this.el('div', 'cdp-imagery-item');
      item.append(this.el('div', 'cdp-signal-desc', row.title));
      if (row.eventAt) item.append(this.el('div', 'cdp-signal-time', `Confirmed ${row.eventAt.slice(0, 10)}`));
      block.append(item);
    }
    block.append(this.el('p', 'cdp-economic-source', `${family.attribution}. Radar statistics changed at the site; this does not say what changed.`));
    return block;
  }

  private buildWaterEvidence(family: import('../../shared/country-signal-observations').CountrySignalOutcome | undefined): HTMLElement | null {
    if (family?.state !== 'observed') return null;
    const block = this.el('div', 'cdp-water-evidence');
    block.append(this.el('div', 'cdp-imagery-title', t('components.reservoirLevels.countryEvidence.heading')));
    const reservoirs = this.currentReservoirs();
    if (reservoirs) {
      block.append(reservoirSummaryLine(reservoirs, this.reservoirFormatContext()), this.reservoirCards(reservoirs));
    } else {
      if (family.observations.length === 0) block.append(this.makeEmpty(t('components.reservoirLevels.countryEvidence.empty')));
      for (const row of family.observations) {
        const item = this.el('div', 'cdp-imagery-item');
        item.append(this.el('div', 'cdp-signal-desc', row.title));
        if (row.eventAt) item.append(this.el('div', 'cdp-signal-time', t('components.reservoirLevels.countryEvidence.measured', { date: row.eventAt.slice(0, 10) })));
        block.append(item);
      }
    }
    block.append(this.el('p', 'cdp-economic-source', t('components.reservoirLevels.card.source')));
    return block;
  }

  private currentReservoirs(): ReservoirLevel[] | null {
    const context = this.reservoirContext;
    return context && context.code === this.currentCode && context.reservoirs.length > 0 ? context.reservoirs : null;
  }

  private reservoirFormatContext() {
    return { t, locale: document.documentElement.lang || 'en', nowMs: Date.now() };
  }

  private reservoirCards(reservoirs: readonly ReservoirLevel[]): HTMLElement {
    const ctx = this.reservoirFormatContext();
    const list = this.el('div', 'wl-cards');
    for (const r of sortReservoirCards(reservoirs)) list.append(reservoirCard(r, ctx, { nextPass: this.reservoirNextPasses?.get(r.id) ?? null }));
    return list;
  }

  private rerenderWaterEvidence(): void {
    const old = this.signalsBody?.querySelector('.cdp-water-evidence');
    const value = this.qualifiedCountrySignals;
    if (!old || value?.countryCode !== this.currentCode) return;
    const water = this.buildWaterEvidence(value.families.find(family => family.family === 'water'));
    if (water) old.replaceWith(water);
  }

  public updateNews(headlines: NewsItem[]): void {
    if (!this.newsBody) return;
    this.newsBody.replaceChildren();
    this.currentHeadlines = [];

    const eligible = headlines.filter((item) => !LINK_SHARING_FEEDS.has(item.source));
    const newestTs = eligible.reduce((max, item) => Math.max(max, effectivePubDateMs(item)), 0);
    const freshCutoff = newestTs > 0 ? newestTs - 24 * 60 * 60 * 1000 : 0;
    const isFresh = (item: NewsItem) => freshCutoff > 0 && effectivePubDateMs(item) >= freshCutoff;
    const compare = (a: NewsItem, b: NewsItem) => {
      const freshness = Number(isFresh(b)) - Number(isFresh(a));
      if (freshness !== 0) return freshness;
      const sa = SEVERITY_ORDER[this.toThreatLevel(a.threat?.level)];
      const sb = SEVERITY_ORDER[this.toThreatLevel(b.threat?.level)];
      if (sb !== sa) return sb - sa;
      return effectivePubDateMs(b) - effectivePubDateMs(a);
    };

    const sorted = eligible.sort(compare);

    const deduped = dedupeHeadlines(sorted, (it) => it.tier ?? getSourceTier(itemAttribution(it).provenanceName), isFresh)
      .sort((a, b) => compare(a.item, b.item));

    this.currentHeadlineCount = deduped.length;
    this.currentHeadlines = deduped.map(({ item }) => item);
    this.renderBriefHeadlines();

    if (deduped.length === 0) {
      this.newsBody.append(this.makeEmpty(t('countryBrief.noNews')));
      return;
    }

    for (let i = 0; i < deduped.length; i++) {
      const { item, items } = deduped[i]!;
      // Count outlets, not feed labels: a search feed's copy and the outlet's own are one publisher.
      const evidence = evidenceFromCluster({ allItems: items.map((it) => ({ ...it, source: itemAttribution(it).provenanceName })) });
      const corroboration = assessCorroboration(evidence);
      const row = this.el('a', 'cdp-news-item');
      row.id = `cdp-news-${i + 1}`;
      const href = validateUrl(item.link);
      if (href) {
        row.setAttribute('href', href);
        row.setAttribute('target', '_blank');
        row.setAttribute('rel', 'noopener');
      } else {
        row.removeAttribute('href');
      }

      const top = this.el('div', 'cdp-news-top');
      const { publisher: displaySource, provenanceName: provenanceSource } = itemAttribution(item);
      const tier = declaredSourceTier(provenanceSource);
      const sourceType = getSourceType(provenanceSource);
      if (tier !== null) {
        const tierBadge = this.badge(`T${tier} SRC`, `cdp-tier-badge tier-${tier}`);
        tierBadge.setAttribute(
          'title',
          `${getSourceTierBadgeTitle(sourceType)}. Source tier ${tier}; independent of article severity.`,
        );
        top.append(tierBadge);
      }

      const severity = this.toThreatLevel(item.threat?.level);
      const levelKey = severity === 'info' ? 'low' : severity === 'medium' ? 'moderate' : severity;
      const severityLabel = t(`countryBrief.levels.${levelKey}`);
      const sevBadge = this.badge(severityLabel.toLocaleUpperCase(getCurrentLanguageTag()), `cdp-severity-badge sev-${severity}`);
      sevBadge.setAttribute('title', 'Article severity: how serious the event is. Independent of source tier.');
      top.append(sevBadge);

      const risk = getSourcePropagandaRisk(provenanceSource);
      const riskDescription = describePropagandaBadge(risk, sourceType);
      if (riskDescription) {
        const riskBadge = this.badge(
          riskDescription.label,
          `cdp-state-badge propaganda-badge ${riskDescription.risk}`,
        );
        riskBadge.setAttribute('title', riskDescription.title);
        top.append(riskBadge);
      }
      const factTitle = `${composeProvenanceSummary(risk, sourceType)} ${PERSPECTIVE_LABEL_CAVEAT}`;
      for (const fact of getProvenanceFacts(risk, sourceType)) {
        const factBadge = this.badge(fact.label, `cdp-state-badge provenance-fact ${fact.kind}`);
        factBadge.setAttribute('title', factTitle);
        top.append(factBadge);
      }

      const title = this.el('div', 'cdp-news-title', withoutOwnSourceSuffix(decodeHtmlEntities(item.title), item.publisher?.trim() || item.source));
      const meta = this.el('div', 'cdp-news-meta', `${displaySource} • ${this.formatRelativeTime(item.pubDate)}`);
      const flag = corroborationFlag(corroboration);
      if (flag) {
        const pill = this.el('span', 'corroboration-flag', flag.text);
        pill.setAttribute('title', flag.hint);
        meta.append(pill);
      }
      row.append(top, title, meta);

      // The roster is interactive, so it sits beside the link rather than inside it.
      const entry = this.el('div', 'cdp-news-entry');
      entry.append(row);
      const roster = describePublisherRoster(corroboration, publisherRoster(evidence));
      if (roster) entry.append(renderPublisherRosterElement(roster));

      if (i >= 3) {
        const wrapper = this.el('div', 'cdp-expanded-only');
        wrapper.append(entry);
        this.newsBody.append(wrapper);
      } else {
        this.newsBody.append(entry);
      }
    }
    const more = this.el('button', 'cdp-inline-action cdp-summary-only', `Read all ${deduped.length} headlines ↗`);
    more.type = 'button';
    more.addEventListener('click', () => {
      this.presentation?.selectTopic('security');
      this.newsBody?.closest('section')?.scrollIntoView({ block: 'start' });
    });
    if (deduped.length > 3) this.newsBody.append(more);
  }


  public updateMilitaryActivity(summary: CountryDeepDiveMilitarySummary | null): void {
    this.currentMilitarySummary = summary;
    const card = this.militaryBody?.closest('section');
    if (card) card.dataset.briefCoverage = summary ? summary.coverage ?? 'complete' : 'partial';
    this.renderMilitaryActivity();
  }

  public updateDefenseIndustrialBase(data: GetDefenseIndustrialBaseResponse | null): void {
    this.defenseIndustrialFailure = null;
    this.currentDefenseIndustrial = data;
    this.renderDefenseIndustrialBase();
  }

  public refreshHostedSections(): void {
    if (this.source?.mode !== 'host' || !this.currentCode) return;
    const code = this.currentCode;
    this.renderAtlasExposure(true);
    if (this.foodStocksBody) void this.renderFoodStocks(code, this.foodStocksBody);
    if (this.demographicsBody) void this.renderDemographicsCapability(code, this.demographicsBody);
    if (this.fiveFactorScorecardBody) {
      this.fiveFactorScorecardAbortController?.abort();
      const request = new AbortController();
      this.fiveFactorScorecardAbortController = request;
      void this.renderFiveFactorScorecard(code, this.fiveFactorScorecardBody, request.signal);
    }
    void this.resilienceWidget?.refresh();
  }

  public async settleHostedOpeningReads(): Promise<void> {
    const signal = this.signal;
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void Promise.allSettled([this.hostedAtlasRead, this.hostedResilienceRead]).then(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      });
    });
    signal.throwIfAborted();
  }

  public syncCountryPremiumSectionsAccess(hasAccess: boolean): void {
    this.outputClose?.();
    this.destroyIntelMemory();
    this.costShockCalcAbort?.abort();
    if (this.costShockCalcDebounceTimer) clearTimeout(this.costShockCalcDebounceTimer);
    this.foodStocksRequestId++;
    this.demographicsCapabilityRequestId++;
    if (!hasAccess) { this.cachedTradeExposureData = null; this.cachedSectors = []; }
    for (const id of ['trade', 'food', 'demographics', 'debt', 'sanctions', 'flows', 'tariffs', 'products', 'scenario', 'commodities'] as const) {
      const section = this.sections.find(section => section.id === id);
      if (section) section.body.replaceChildren(hasAccess
        ? this.makeLoading(`Loading ${section.title.toLowerCase()}…`)
        : this.makeProLocked(`Upgrade to PRO for ${section.title.toLowerCase()}`));
    }
    if (this.intelMemoryBody) {
      this.intelMemoryBody.replaceChildren(hasAccess
        ? this.makeLoading(t('countryBrief.intelMemory.loading'))
        : this.makeProLocked(t('countryBrief.intelMemory.proLocked')));
    }
    if (this.shockScenarioWidget?.isConnected) this.shockScenarioWidget.replaceWith(this.renderShockScenarioWidget());
    if (hasAccess && this.currentCode) {
      if (this.foodStocksBody) void this.renderFoodStocks(this.currentCode, this.foodStocksBody);
      if (this.demographicsBody) void this.renderDemographicsCapability(this.currentCode, this.demographicsBody);
      if (this.cachedTradeExposureData?.primaryChokepointId) {
        void this.loadCostShock(this.cachedTradeExposureData.primaryChokepointId);
      } else if (this.tradeExposureBody?.querySelector('.cdp-empty')) {
        this.updateMultiSectorCostShock(null);
      }
    }
    this.currentDefenseIndustrial = null;
    this.renderDefenseIndustrialBase(hasAccess ? 'loading' : 'locked');
    if (!this.commodityVulnerabilityBody) return;
    this.commodityVulnerabilityBody.replaceChildren(hasAccess
      ? this.makeLoading(t('components.supplyVulnerability.loading'))
      : this.makeProLocked(t('components.supplyVulnerability.proLocked')));
  }

  public mountIntelMemory(code: string, signal: AbortSignal): void {
    if (this.source?.mode === 'host' || !this.canRequestPremium() || !this.intelMemoryBody) return;
    if (this.currentCode?.toUpperCase() !== code.toUpperCase()) return;
    if (this.signal.aborted || signal.aborted) return;
    this.destroyIntelMemory();
    const panelSignal = this.signal;
    const mountController = new AbortController();
    const onPanelAbort = (): void => mountController.abort(panelSignal.reason);
    const onCallerAbort = (): void => mountController.abort(signal.reason);
    panelSignal.addEventListener('abort', onPanelAbort, { once: true });
    signal.addEventListener('abort', onCallerAbort, { once: true });
    this.intelMemorySignalCleanup = () => {
      panelSignal.removeEventListener('abort', onPanelAbort);
      signal.removeEventListener('abort', onCallerAbort);
    };
    this.intelMemory = new CountryIntelMemory(
      this.intelMemoryBody,
      code,
      mountController.signal,
    );
  }

  private destroyIntelMemory(): void {
    this.intelMemorySignalCleanup?.();
    this.intelMemorySignalCleanup = null;
    this.intelMemory?.destroy();
    this.intelMemory = null;
  }

  private renderMilitaryActivity(): void {
    if (!this.militaryBody) return;
    this.militaryBody.replaceChildren();

    const summary = this.currentMilitarySummary;
    if (summary) {
      const stats = this.el('div', 'cdp-military-grid');
      stats.append(
        this.metric(t('countryBrief.ownFlights'), summary.ownFlights === null ? 'Unavailable' : String(summary.ownFlights), 'cdp-chip-neutral'),
        this.metric(t('countryBrief.foreignFlights'), summary.foreignFlights === null ? 'Unavailable' : String(summary.foreignFlights), (summary.foreignFlights ?? 0) > 0 ? 'cdp-chip-danger' : 'cdp-chip-neutral'),
        this.metric(t('countryBrief.navalVessels'), summary.nearbyVessels === null ? 'Unavailable' : String(summary.nearbyVessels), 'cdp-chip-neutral'),
        this.metric(t('countryBrief.foreignPresence'), summary.foreignPresence === null ? 'Unknown' : summary.foreignPresence ? t('countryBrief.detected') : t('countryBrief.notDetected'), summary.foreignPresence === null ? 'cdp-chip-neutral' : summary.foreignPresence ? 'cdp-chip-danger' : 'cdp-chip-success'),
      );
      this.militaryBody.append(stats);
      for (const note of summary.coverageNotes ?? []) this.militaryBody.append(this.el('p', 'cdp-economic-source', note));

      const basesTitle = this.el('div', 'cdp-subtitle', t('countryBrief.nearestBases'));
      this.militaryBody.append(basesTitle);
      if (summary.nearestBases.length === 0) {
        this.militaryBody.append(this.makeEmpty(t('countryBrief.noBasesNearby')));
      } else {
        const list = this.el('ul', 'cdp-base-list');
        for (const base of summary.nearestBases.slice(0, 3)) {
          const item = this.el('li', 'cdp-base-item');
          item.append(
            this.el('span', 'cdp-base-name', base.name),
            this.el('span', 'cdp-base-distance', `${Math.round(base.distanceKm)} km`),
          );
          list.append(item);
        }
        this.militaryBody.append(list);
      }
    }

    if (!summary) this.militaryBody.append(this.makeEmpty('Live flight and vessel observations are unavailable in this view.'));
    this.defenseIndustrialBody = this.el('div', 'cdp-defense-industrial-mount');
    this.militaryBody.append(this.defenseIndustrialBody);
    this.renderDefenseIndustrialBase();
  }

  private renderDefenseIndustrialBase(state: 'current' | 'loading' | 'locked' = 'current'): void {
    const body = this.defenseIndustrialBody;
    if (!body) return;
    body.replaceChildren();
    if (state === 'loading') {
      body.append(this.makeLoading('Loading defense industrial base...'));
      return;
    }
    if (state === 'locked') {
      body.append(this.makeProLocked(t('countryBrief.defenseIndustrialBase.proLocked')));
      return;
    }
    const failure = this.defenseIndustrialFailure;
    if (failure?.state === 'locked') {
      const notice = this.makeProLocked(failure.reason);
      notice.dataset.briefState = 'locked';
      body.append(notice);
      return;
    }
    // Pro (#6438). The gate lives here rather than only at the fetch site
    // because renderMilitaryActivity() also re-runs on updateMilitaryActivity,
    // whose free-tier flight/base data stays free — without this the section
    // would simply vanish for a free viewer instead of naming the paywall.
    if (!this.canRequestPremium()) {
      body.append(this.makeProLocked(t('countryBrief.defenseIndustrialBase.proLocked')));
      return;
    }
    if (!this.currentDefenseIndustrial?.available) {
      body.append(this.makeEmpty(failure?.reason ?? 'Defense-industrial observations are unavailable.'));
      return;
    }
    body.append(renderDefenseIndustrialSection(
      this.currentDefenseIndustrial,
      (label, value, chipClass) => this.metric(label, value, chipClass),
    ));
    if (failure) body.append(this.makeEmpty(`${failure.reason} Previously loaded observations remain visible.`));
  }

  public updateInfrastructure(countryCode: string): void {
    if (!this.infrastructureBody) return;
    this.infrastructureBody.replaceChildren();

    const centroid = getCountryCentroid(countryCode, ME_STRIKE_BOUNDS);
    if (!centroid) {
      this.infrastructureBody.append(this.makeEmpty(t('countryBrief.noGeometry')));
      return;
    }

    const assets = getCountryInfrastructure(centroid.lat, centroid.lon, countryCode, INFRA_TYPES);
    if (assets.length === 0) {
      this.infrastructureBody.append(this.makeEmpty(t('countryBrief.noInfrastructure')));
      return;
    }

    this.infrastructureByType.clear();
    for (const type of INFRA_TYPES) {
      const matches = assets.filter((asset) => asset.type === type);
      this.infrastructureByType.set(type, matches);
    }

    const grid = this.el('div', 'cdp-infra-grid');
    for (const type of INFRA_TYPES) {
      const list = this.infrastructureByType.get(type) ?? [];
      if (list.length === 0) continue;
      const card = this.el('button', 'cdp-infra-card');
      card.setAttribute('type', 'button');
      card.addEventListener('click', () => this.highlightInfrastructure(type));

      const icon = this.el('span', 'cdp-infra-icon', INFRA_ICONS[type]);
      const label = this.el('span', 'cdp-infra-label', t(`countryBrief.infra.${type}`));
      const count = this.el('span', 'cdp-infra-count', String(list.length));
      card.append(icon, label, count);
      grid.append(card);
    }
    this.infrastructureBody.append(grid);

    const expandedDetails = this.el('div', 'cdp-expanded-only');
    for (const type of INFRA_TYPES) {
      const list = this.infrastructureByType.get(type) ?? [];
      if (list.length === 0) continue;
      const typeLabel = this.el('div', 'cdp-subtitle', `${INFRA_ICONS[type]} ${t(`countryBrief.infra.${type}`)}`);
      expandedDetails.append(typeLabel);
      const ul = this.el('ul', 'cdp-base-list');
      for (const asset of list.slice(0, 5)) {
        const li = this.el('li', 'cdp-base-item');
        li.append(
          this.el('span', 'cdp-base-name', asset.name),
          this.el('span', 'cdp-base-distance', `${Math.round(asset.distanceKm)} km`),
        );
        ul.append(li);
      }
      expandedDetails.append(ul);
    }

    const nearbyPorts = PORTS
      .map((port) => ({
        ...port,
        distanceKm: haversineDistanceKm(centroid.lat, centroid.lon, port.lat, port.lon),
      }))
      .filter((port) => port.distanceKm <= 1500)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, 5);

    if (nearbyPorts.length > 0) {
      const portsTitle = this.el('div', 'cdp-subtitle', `\u2693 ${t('countryBrief.nearbyPorts')}`);
      expandedDetails.append(portsTitle);
      const portList = this.el('ul', 'cdp-base-list');
      for (const port of nearbyPorts) {
        const li = this.el('li', 'cdp-base-item');
        li.append(
          this.el('span', 'cdp-base-name', `${port.name} (${port.type})`),
          this.el('span', 'cdp-base-distance', `${Math.round(port.distanceKm)} km`),
        );
        portList.append(li);
      }
      expandedDetails.append(portList);
    }

    this.infrastructureBody.append(expandedDetails);
  }

  public updateEconomicIndicators(indicators: CountryDeepDiveEconomicIndicator[]): void {
    this.economicIndicators = indicators;
    this.renderEconomicIndicators();
  }

  public updateChinaCountrySummary(data: ChinaCountrySummaryData): void {
    if (this.currentCode?.toUpperCase() !== 'CN' || !this.chinaSummaryBody) return;
    this.renderChinaCountrySummary(data.groups);
  }

  public updateCountryFacts(data: CountryFactsData): void {
    if (!this.factsBody) return;
    this.factsBody.replaceChildren();

    if (!data.headOfState && !data.wikipediaSummary && data.population === 0 && !data.capital) {
      this.factsBody.append(this.makeEmpty(t('countryBrief.noFacts')));
      return;
    }

    if (data.wikipediaThumbnailUrl) {
      const img = this.el('img', 'cdp-facts-thumbnail');
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = validateUrl(data.wikipediaThumbnailUrl);
      this.factsBody.append(img);
    }

    if (data.wikipediaSummary) {
      const summaryText = data.wikipediaSummary.length > 300
        ? data.wikipediaSummary.slice(0, 300) + '...'
        : data.wikipediaSummary;
      this.factsBody.append(this.el('p', 'cdp-facts-summary', summaryText));
    }

    const grid = this.el('div', 'cdp-facts-grid');

    const popStr = data.population >= 1_000_000_000
      ? `${(data.population / 1_000_000_000).toFixed(1)}B`
      : data.population >= 1_000_000
        ? `${(data.population / 1_000_000).toFixed(1)}M`
        : data.population.toLocaleString(getLocale());
    grid.append(this.factItem(t('countryBrief.facts.population'), popStr));
    grid.append(this.factItem(t('countryBrief.facts.capital'), data.capital));
    grid.append(this.factItem(t('countryBrief.facts.area'), `${data.areaSqKm.toLocaleString(getLocale())} km\u00B2`));

    const rawTitle = data.headOfStateTitle || '';
    const hosLabel = rawTitle.length > 30 ? t('countryBrief.facts.headOfState') : (rawTitle || t('countryBrief.facts.headOfState'));
    grid.append(this.factItem(hosLabel, data.headOfState));
    grid.append(this.factItem(t('countryBrief.facts.languages'), data.languages.join(', ')));
    grid.append(this.factItem(t('countryBrief.facts.currencies'), data.currencies.join(', ')));

    this.factsBody.append(grid);
    this.factsBody.append(this.el('p', 'cdp-economic-source', 'Configured structured facts source: Wikidata.'));
    if (data.wikipediaSummary.trim()) {
      this.factsBody.append(this.el('p', 'cdp-measure-note', 'Description: Wikipedia.'));
    }
    this.factsBody.append(this.el('p', 'cdp-measure-note', 'Reference years are not supplied.'));
  }

  public updateHousingCycle(data: {
    residential?: { indexValue: number; qoqChange: number | null; yoyChange: number | null; period: string } | null;
    commercial?: { indexValue: number; qoqChange: number | null; yoyChange: number | null; period: string } | null;
    dsr?: { dsrPct: number; change: number | null; period: string } | null;
  } | null): void {
    if (!this.housingBody) return;
    this.housingBody.replaceChildren();
    if (!data || (!data.residential && !data.commercial && !data.dsr)) {
      this.housingBody.append(this.makeEmpty('No BIS housing cycle data for this country'));
      return;
    }
    const grid = this.el('div', 'cdp-housing-grid');
    const measures = [
      { label: 'Residential property', value: data.residential?.indexValue, unit: 'Real price index', change: data.residential?.yoyChange, period: data.residential?.period, comparison: 'year over year' },
      { label: 'Commercial property', value: data.commercial?.indexValue, unit: 'Real price index', change: data.commercial?.yoyChange, period: data.commercial?.period, comparison: 'year over year' },
      { label: 'Household debt service', value: data.dsr?.dsrPct, unit: '% of income', change: data.dsr?.change, period: data.dsr?.period, comparison: 'quarter over quarter' },
    ];
    for (const measure of measures) {
      const tile = this.el('div', 'cdp-housing-measure');
      const available = measure.value != null && Number.isFinite(measure.value);
      tile.append(this.el('h4', '', measure.label),
        this.el('div', 'cdp-metric-hero', available ? measure.value!.toFixed(1) : '—'),
        this.el('div', 'cdp-measure-note', available ? measure.unit : 'Not available'));
      const change = measure.change;
      if (change != null && Number.isFinite(change)) {
        const direction = change > 0 ? '↑ Rising' : change < 0 ? '↓ Falling' : '→ Unchanged';
        tile.append(this.el('div', 'cdp-measure-change', `${this.formatPctTrend(change)} · ${direction}`),
          this.el('div', 'cdp-measure-note', measure.comparison));
      }
      tile.append(this.el('div', 'cdp-economic-source', `BIS · ${measure.period || 'Period not available'}`));
      grid.append(tile);
    }
    this.housingBody.append(grid);
    this.housingBody.append(this.el('p', 'cdp-measure-note', 'Real prices are adjusted for inflation. Debt service measures household payments relative to income.'));
  }

  public updateNationalDebt(entry: { debtToGdp: number; debtUsd: number; annualGrowth: number; source: string } | null): void {
    if (!this.debtBody) return;
    this.debtBody.replaceChildren();
    if (!entry) {
      this.debtBody.append(this.makeEmpty('No national debt data available'));
      return;
    }
    const ratio = this.el('div', 'cdp-debt-ratio');
    ratio.append(this.el('span', 'cdp-measure-note', 'Government debt / GDP'),
      this.el('div', 'cdp-metric-hero', `${entry.debtToGdp.toFixed(1)}%`));
    const meter = this.el('div', 'cdp-debt-meter');
    meter.setAttribute('aria-hidden', 'true');
    const fill = this.el('span');
    fill.style.width = `${Math.min(100, Math.max(0, entry.debtToGdp / 2))}%`;
    meter.append(fill);
    const scale = this.el('div', 'cdp-debt-scale cdp-measure-note');
    scale.append(...['0%', '100% of GDP', '200%+'].map(label => this.el('span', '', label)));
    ratio.append(meter, scale);
    const detail = this.el('div', 'cdp-debt-detail');
    detail.append(this.proMetricBox('Annual change in debt-to-GDP ratio', this.formatPctTrend(entry.annualGrowth)));
    if (Number.isFinite(entry.debtUsd) && entry.debtUsd >= 0 && entry.debtUsd < 1e16) {
      detail.append(this.proMetricBox('Total government debt', this.formatMoney(entry.debtUsd)));
    } else {
      const raw = this.el('details', 'cdp-data-quality');
      raw.append(this.el('summary', '', 'Total debt unavailable · source value needs review'),
        this.el('p', '', `Reported value: ${entry.debtUsd} USD. The magnitude is outside the supported display range.`));
      detail.append(raw);
    }
    const layout = this.el('div', 'cdp-debt-layout');
    layout.append(ratio, detail);
    this.debtBody.append(layout, this.el('div', 'cdp-economic-source', `Source: ${entry.source}`),
      this.el('p', 'cdp-measure-note', '100% of GDP is a size reference, not a risk threshold.'));
  }

  public updateNo2Activity({ region, stale, attribution }: No2CountryReading): void {
    if (!this.no2ActivityBody) return;
    this.no2ActivityBody.replaceChildren();
    if (!region) {
      this.no2ActivityBody.append(this.makeEmpty('No NO2 activity region is registered for this country.'));
      return;
    }
    const line = this.el('p', `cdp-no2-activity cdp-no2-activity-${region.state}`);
    line.dataset.no2State = region.state;
    if (region.state === 'pending') {
      line.textContent = 'Baseline pending: prior-year windows are still being fetched, so there is no reading yet.';
    } else if (region.state === 'excluded') {
      line.textContent = `No reading this window: ${region.exclusion ? NO2_ACTIVITY_EXCLUSION_LABELS[region.exclusion] : NO2_ACTIVITY_STATE_LABELS.excluded}.`;
    } else {
      const strong = this.el('strong', '', `${NO2_ACTIVITY_STATE_LABELS[region.state]} ${formatNo2Change(region.changePercent)}`);
      strong.style.color = `rgb(${NO2_ACTIVITY_COLORS[region.state].join(', ')})`;
      line.append(strong, ` vs the same window in ${region.baselineYears.join(', ')}`);
    }
    this.no2ActivityBody.append(
      line,
      this.el('p', 'cdp-measure-note', `${region.windowStart} to ${region.windowEnd}, ${region.validDays} valid days`),
    );
    if (stale) this.no2ActivityBody.append(this.el('p', 'cdp-measure-note cdp-no2-stale', 'Stale: the dataset is older than its 72-hour refresh budget, so this reading may be out of date.'));
    if (attribution) this.no2ActivityBody.append(this.el('p', 'cdp-economic-source', attribution));
  }

  public updateSanctionsPressure(data: { entryCount: number; sanctionsActive?: boolean } | null): void {
    if (!this.sanctionsBody) return;
    this.sanctionsBody.replaceChildren();
    if (!data) {
      this.sanctionsBody.append(this.makeEmpty('No sanctions data available'));
      return;
    }
    const grid = this.el('div', 'cdp-pro-metric-grid');
    grid.append(
      this.proMetricBox('Sanctioned Entities', String(data.entryCount)),
      this.proMetricBox('Status', data.sanctionsActive ? 'Active' : 'None'),
    );
    this.sanctionsBody.append(grid);
    this.sanctionsBody.append(
      this.el('p', 'cdp-economic-source', 'Configured dataset sources: OFAC SDN and Consolidated lists; Global Affairs Canada consolidated sanctions.'),
      this.el('p', 'cdp-measure-note', 'Count includes merged records linked to this country. Active means the count is greater than zero, not a legal assessment of the country.'),
      this.el('p', 'cdp-measure-note', 'Per-source contributions, coverage and publication dates are not supplied here.'),
    );
  }

  public updateComtradeFlows(flows: Array<{ partnerName: string; cmdDesc: string; tradeValueUsd: number; yoyChange: number }> | null): void {
    if (!this.comtradeBody) return;
    this.comtradeBody.replaceChildren();
    if (!flows || flows.length === 0) {
      this.comtradeBody.append(this.makeEmpty('No data available'));
      const emptyScope = this.el('p', 'cdp-comtrade-scope', t('components.tradePolicy.comtradeNationalScope'));
      emptyScope.dataset.comtradeScope = 'national';
      this.comtradeBody.append(emptyScope);
      return;
    }
    const table = this.el('table', 'cdp-pro-flow-table');
    const thead = this.el('thead');
    const hr = this.el('tr');
    for (const col of ['Partner', 'Commodity', 'Value', 'Year-over-year change']) {
      hr.append(this.el('th', '', col));
    }
    thead.append(hr);
    table.append(thead);
    const tbody = this.el('tbody');
    for (const f of flows.slice(0, 5)) {
      const tr = this.el('tr');
      tr.append(this.el('td', '', f.partnerName));
      const cmdTd = this.el('td', '');
      cmdTd.textContent = f.cmdDesc.length > 25 ? f.cmdDesc.slice(0, 22) + '...' : f.cmdDesc;
      cmdTd.title = f.cmdDesc;
      tr.append(cmdTd);
      tr.append(this.el('td', '', this.formatMoney(f.tradeValueUsd)));
      const yoyTd = this.el('td', f.yoyChange >= 0 ? 'cdp-pro-trend-up' : 'cdp-pro-trend-down');
      yoyTd.textContent = this.formatPctTrend(f.yoyChange);
      tr.append(yoyTd);
      tbody.append(tr);
    }
    table.append(tbody);
    this.comtradeBody.append(table);
    // Reporter-neutral: this panel renders whichever country the user opened
    // (country-intel.ts resolves iso2ToComtradeReporterCode per country), so a
    // caption naming reporter 156 would be false for every country but CN.
    const scope = this.el('p', 'cdp-comtrade-scope', t('components.tradePolicy.comtradeNationalScope'));
    scope.dataset.comtradeScope = 'national';
    this.comtradeBody.append(scope);
  }

  public updateTariffTrends(data: CountryTariffTrendsData | null): void {
    if (!this.tariffBody) return;
    this.tariffBody.replaceChildren();
    if (!data || !Number.isFinite(data.currentRate) || data.currentRate < 0) {
      this.tariffBody.append(this.makeEmpty('No tariff data available'));
      return;
    }
    const layout = this.el('div', 'cdp-tariff-layout');
    const rate = this.el('div');
    rate.append(this.el('div', 'cdp-measure-note', data.effectiveTariffRate ? 'Effective tariff rate' : 'Reported annual tariff rate'), this.el('div', 'cdp-metric-hero', `${data.currentRate.toFixed(2)}%`));
    const direction = data.trend === 'rising' ? '↑ Rising' : data.trend === 'falling' ? '↓ Falling' : data.trend === 'stable' ? '→ Unchanged' : 'Trend not available';
    const trend = this.el('div', 'cdp-tariff-trend');
    trend.append(this.el('h4', '', direction), this.el('p', 'cdp-measure-note', 'Direction compares the two latest reported annual observations.'));
    layout.append(rate, trend);
    this.tariffBody.append(layout);
    const provenance = this.el('div', 'cdp-measure-note');
    provenance.style.overflowWrap = 'anywhere';
    const effective = data.effectiveTariffRate;
    if (effective) {
      provenance.append(this.el('div', '', `Source: ${effective.sourceName || 'Not supplied'}`));
      if (effective.sourceUrl) {
        try {
          const url = new URL(effective.sourceUrl);
          if (url.protocol === 'https:' || url.protocol === 'http:') {
            const link = this.el('a', '', 'Original source');
            link.style.color = 'var(--accent)';
            link.href = effective.sourceUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            provenance.append(link);
          }
        } catch {}
      }
      provenance.append(
        this.el('div', '', `Observation period: ${effective.observationPeriod || 'Not supplied'}`),
        this.el('div', '', `Source page updated: ${effective.updatedAt || 'Not supplied'}`),
      );
    } else {
      const latest = data.datapoints[data.datapoints.length - 1];
      if (latest) provenance.append(this.el('div', '', `Annual observation: ${latest.year}`));
      provenance.append(this.el('div', '', 'Effective rate source metadata: Not supplied'));
    }
    this.tariffBody.append(provenance);
    if (data.datapoints.length > 0) {
      const history = this.el('details', 'cdp-tariff-history');
      history.append(this.el('summary', '', `View ${data.datapoints.length} annual observations`));
      const table = this.el('table', 'cdp-pro-flow-table');
      for (const point of data.datapoints) {
        const row = this.el('tr');
        row.append(this.el('th', '', String(point.year)), this.el('td', '', `${point.tariffRate.toFixed(2)}%`));
        table.append(row);
      }
      history.append(table);
      this.tariffBody.append(history);
    }
  }

  /**
   * Mount the Cost Shock Calculator with its initial data and slider.
   * Called once per country load with the first (default 30-day) response.
   */
  public updateMultiSectorCostShock(data: MultiSectorShockResponse | null): void {
    if (!this.costShockCalcBody) return;
    this.costShockCalcBody.replaceChildren();
    this.costShockCalcTable = null;
    this.costShockCalcTotalLabel = null;
    this.costShockCalcDurationLabel = null;
    this.costShockCalcStatus = null;
    this.costShockCalcResultDays = null;
    this.costShockCalcPrimaryChokepoint = null;

    if (!data || data.unavailableReason || !data.sectors.length) {
      this.costShockCalcBody.append(this.makeEmpty(data?.unavailableReason || 'No cost shock scenario available for this country.'));
      return;
    }

    this.costShockCalcPrimaryChokepoint = data.chokepointId;
    this.costShockCalcClosureDays = Number.isFinite(data.closureDays) && data.closureDays > 0 ? data.closureDays : 30;
    this.costShockCalcResultDays = this.costShockCalcClosureDays;

    // ── Header line: chokepoint + war risk tier badge ────────────────────
    const header = this.el('div', 'cdp-cost-shock-calc-header');
    const cpName = STRATEGIC_WATERWAYS.find(w => w.id === data.chokepointId)?.name
      ?? data.chokepointId.replace(/_/g, ' ');
    header.append(this.el('span', 'cdp-cost-shock-calc-cp', `Primary: ${cpName}`));
    const tierShort = data.warRiskTier.replace('WAR_RISK_TIER_', '').replace(/_/g, ' ');
    header.append(this.el('span', 'cdp-cost-shock-calc-tier', `War risk: ${tierShort || 'NORMAL'}`));
    this.costShockCalcBody.append(header);

    // ── Slider ──────────────────────────────────────────────────────────
    const sliderWrap = this.el('div', 'cdp-cost-shock-calc-slider-wrap');
    const sliderLabel = this.el('label', 'cdp-cost-shock-calc-slider-label');
    sliderLabel.append(document.createTextNode('Closure duration: '));
    this.costShockCalcDurationLabel = this.el('strong', 'cdp-cost-shock-calc-duration-value', `${this.costShockCalcClosureDays} days`);
    sliderLabel.append(this.costShockCalcDurationLabel);
    sliderWrap.append(sliderLabel);

    const slider = this.el('input', 'cdp-cost-shock-calc-slider');
    slider.type = 'range';
    slider.min = '1';
    slider.max = '90';
    slider.step = '1';
    slider.value = String(this.costShockCalcClosureDays);
    slider.setAttribute('aria-label', 'Chokepoint closure duration in days');
    slider.addEventListener('input', this.handleCostShockSliderInput);
    sliderWrap.append(slider);

    const ticks = this.el('div', 'cdp-cost-shock-calc-ticks');
    for (const label of ['1d', '30d', '60d', '90d']) {
      ticks.append(this.el('span', 'cdp-cost-shock-calc-tick', label));
    }
    sliderWrap.append(ticks);
    this.costShockCalcBody.append(sliderWrap);
    this.costShockCalcStatus = this.el('div', 'cdp-card-footer', `Results for ${this.costShockCalcResultDays}-day calculation.`);
    this.costShockCalcStatus.setAttribute('role', 'status');
    this.costShockCalcStatus.setAttribute('aria-live', 'polite');
    this.costShockCalcBody.append(this.costShockCalcStatus);

    // ── Table ───────────────────────────────────────────────────────────
    const table = this.el('table', 'cdp-cost-shock-calc-table');
    const thead = this.el('thead');
    const headerRow = this.el('tr');
    headerRow.append(this.el('th', '', 'Sector'));
    headerRow.append(this.el('th', 'cdp-cost-shock-calc-cost-col', 'Added Cost'));
    thead.append(headerRow);
    table.append(thead);
    const tbody = this.el('tbody');
    table.append(tbody);
    this.costShockCalcTable = tbody;
    this.costShockCalcBody.append(table);

    // ── Total row ───────────────────────────────────────────────────────
    const totalRow = this.el('div', 'cdp-cost-shock-calc-total-row');
    totalRow.append(this.el('span', 'cdp-cost-shock-calc-total-label', 'Total'));
    this.costShockCalcTotalLabel = this.el('span', 'cdp-cost-shock-calc-total-value', '$0');
    totalRow.append(this.costShockCalcTotalLabel);
    this.costShockCalcBody.append(totalRow);

    this.costShockCalcBody.append(
      this.el('div', 'cdp-card-footer', 'Added cost = annual imports × (bypass freight uplift + war risk bps) × closure days / 365'),
    );

    this.renderMultiSectorShockRows(data.sectors);
    if (Number.isFinite(data.totalAddedCost) && data.totalAddedCost >= 0) {
      this.costShockCalcTotalLabel.textContent = this.formatMoney(data.totalAddedCost);
    }
  }

  /** Render (or re-render) just the cost-shock table rows + total. */
  private renderMultiSectorShockRows(sectors: MultiSectorShock[]): void {
    if (!this.costShockCalcTable || !this.costShockCalcTotalLabel) return;
    const tbody = this.costShockCalcTable;
    tbody.replaceChildren();

    const sorted = [...sectors].sort((a, b) => b.totalCostShock - a.totalCostShock);
    let total = 0;
    for (const s of sorted) {
      const tr = this.el('tr', 'cdp-cost-shock-calc-row');
      const labelCell = this.el('td', 'cdp-cost-shock-calc-sector', s.hs2Label || HS2_SHORT_LABELS[s.hs2] || `HS${s.hs2}`);
      const costCell = this.el('td', 'cdp-cost-shock-calc-cost', this.formatMoney(s.totalCostShock));
      if (s.totalCostShock === 0) costCell.classList.add('cdp-cost-shock-calc-cost--zero');
      tr.append(labelCell, costCell);
      tbody.append(tr);
      total += s.totalCostShock;
    }
    this.costShockCalcTotalLabel.textContent = this.formatMoney(total);
  }

  private readonly handleCostShockSliderInput = (ev: Event): void => {
    const target = ev.target as HTMLInputElement | null;
    if (!target) return;
    const days = Math.max(1, Math.min(90, Number(target.value) || 30));
    this.costShockCalcClosureDays = days;
    if (this.costShockCalcDurationLabel) {
      this.costShockCalcDurationLabel.textContent = `${days} day${days === 1 ? '' : 's'}`;
    }
    this.setCostShockCalculationStatus('loading');
    this.scheduleCostShockRefetch(days);
  };

  private setCostShockCalculationStatus(state: 'loading' | 'unavailable', reason?: string): void {
    const status = this.costShockCalcStatus;
    if (!status) return;
    status.className = state === 'loading' ? 'cdp-loading-inline' : 'cdp-card-footer';
    if (state === 'unavailable') status.dataset.briefState = 'unavailable';
    else delete status.dataset.briefState;
    const request = state === 'loading'
      ? `Calculating ${this.costShockCalcClosureDays}-day scenario.`
      : `${this.costShockCalcClosureDays}-day calculation unavailable.${reason ? ` ${reason}` : ''}`;
    status.textContent = `${request} Retained ${this.costShockCalcResultDays}-day results are shown below.`;
  }

  /** Debounce re-fetch by 300ms so rapid slider drags don't spam the API. */
  private scheduleCostShockRefetch(days: number): void {
    if (this.costShockCalcDebounceTimer) clearTimeout(this.costShockCalcDebounceTimer);
    this.costShockCalcDebounceTimer = setTimeout(() => {
      this.costShockCalcDebounceTimer = null;
      void this.refetchMultiSectorShock(days);
    }, 300);
  }

  private async loadCostShock(chokepoint: string): Promise<void> {
    const code = this.currentCode;
    if (!code || !this.canRequestPremium()) return;
    this.costShockCalcAbort?.abort();
    const request = this.costShockCalcAbort = new AbortController();
    const current = () => !request.signal.aborted && this.currentCode === code && this.canRequestPremium();
    try {
      const data = await (this.source ? this.source.cost(code, chokepoint, 30, request.signal) : fetchMultiSectorCostShock(code, chokepoint, 30, { signal: request.signal }));
      if (current()) this.updateMultiSectorCostShock(data);
    } catch {
      if (current()) this.updateMultiSectorCostShock(null);
    }
  }

  private async refetchMultiSectorShock(days: number): Promise<void> {
    const iso2 = this.currentCode;
    const cp = this.costShockCalcPrimaryChokepoint;
    if (!iso2 || !cp || !this.canRequestPremium()) return;

    // Abort any in-flight fetch before starting a new one.
    this.costShockCalcAbort?.abort();
    const request = this.costShockCalcAbort = new AbortController();
    const current = () => !request.signal.aborted && this.currentCode === iso2 && this.canRequestPremium()
      && this.costShockCalcClosureDays === days && this.costShockCalcPrimaryChokepoint === cp;
    try {
      const resp = await (this.source ? this.source.cost(iso2, cp, days, request.signal) : fetchMultiSectorCostShock(iso2, cp, days, { signal: request.signal }));
      if (!current()) return;
      if (resp.unavailableReason || !resp.sectors.length || resp.closureDays !== days) {
        this.setCostShockCalculationStatus('unavailable', resp.unavailableReason || 'No matching cost scenario returned.');
        return;
      }
      const sliderOwnedFocus = this.costShockCalcBody?.querySelector('.cdp-cost-shock-calc-slider') === document.activeElement;
      this.updateMultiSectorCostShock(resp);
      if (sliderOwnedFocus) this.costShockCalcBody?.querySelector<HTMLInputElement>('.cdp-cost-shock-calc-slider')?.focus();
    } catch {
      if (current()) this.setCostShockCalculationStatus('unavailable');
    }
  }

  private makeProLocked(text: string): HTMLElement {
    const wrap = this.el('div', 'cdp-pro-locked');
    wrap.append(
      this.el('span', 'cdp-pro-lock-icon', '\uD83D\uDD12'),
      this.el('span', 'cdp-pro-lock-text', text),
    );
    return wrap;
  }

  private proMetricBox(label: string, value: string): HTMLElement {
    const box = this.el('div', 'cdp-pro-metric-box');
    box.append(
      this.el('div', 'cdp-pro-metric-label', label),
      this.el('div', 'cdp-pro-metric-value', value),
    );
    return box;
  }

  private formatMoney(usd: number): string {
    if (usd >= 1e12) return `$${(usd / 1e12).toFixed(1)}T`;
    if (usd >= 1e9) return `$${(usd / 1e9).toFixed(1)}B`;
    if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
    if (usd >= 1e3) return `$${(usd / 1e3).toFixed(1)}K`;
    return `$${Math.round(usd).toLocaleString(getLocale())}`;
  }

  /**
   * Format a USD value using the same scale as a reference value so row totals
   * and supplier rows share a unit suffix (issue #2973 bug 5).
   */
  private formatMoneyAtScale(usd: number, referenceUsd: number): string {
    if (referenceUsd >= 1e12) return `$${(usd / 1e12).toFixed(2)}T`;
    if (referenceUsd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
    if (referenceUsd >= 1e6) return `$${(usd / 1e6).toFixed(2)}M`;
    if (referenceUsd >= 1e3) return `$${(usd / 1e3).toFixed(2)}K`;
    return `$${Math.round(usd).toLocaleString(getLocale())}`;
  }

  /**
   * Shared exposure-score color scale used by vuln header and row scores
   * (issue #2973 bug 4).
   */
  private static exposureScoreColor(score: number): string {
    if (score >= 70) return 'var(--danger, #ef4444)';
    if (score > 30) return 'var(--warning, #f59e0b)';
    return 'var(--text-muted, #64748b)';
  }

  private formatPctTrend(pct: number | null | undefined): string {
    if (pct == null || !Number.isFinite(pct)) return '\u2014';
    const sign = pct >= 0 ? '+' : '';
    return `${sign}${pct.toFixed(1)}%`;
  }

  public updateEnergyProfile(data: CountryEnergyProfileData): void {
    if (!this.energyBody) return;
    this.pendingResilienceEnergyMix = data;
    this.renderEnergyProfile(data);
    this.renderReservoirContext();
    this.resilienceWidget?.setEnergyMix(data);
  }

  public updateReservoirContext(code: string, reservoirs: ReservoirLevel[]): void {
    if (code !== this.currentCode) return;
    this.reservoirContext = { code, reservoirs };
    this.renderReservoirContext();
    this.rerenderWaterEvidence();
    // Asked on every update: the loader reuses its predictions for an hour and recomputes once one has elapsed.
    // Skipped in hosted plugin mode, where direct orbital RPC fetches are unmanaged, and for a country
    // with no reservoirs, which has nowhere to show a pass.
    if (this.source?.mode !== 'host' && this.currentReservoirs() && !this.reservoirNextPassesInFlight) {
      this.reservoirNextPassesInFlight = true;
      // Lazy: keeps orbit code out of the brief's chunk.
      const signal = this.signal;
      void import('@/services/climate/reservoir-context-loader').then(({ loadReservoirNextPasses }) => loadReservoirNextPasses(STRATEGIC_RESERVOIR_SITES, { signal })).then((passes) => {
        // An aborted wait resolves null for a country or panel that is gone, not an answer to store.
        if (signal.aborted) return;
        const changed = passes !== this.reservoirNextPasses;
        this.reservoirNextPasses = passes;
        if (!changed || !passes || this.currentReservoirs() == null) return;
        this.renderReservoirContext();
        this.rerenderWaterEvidence();
      }).finally(() => { this.reservoirNextPassesInFlight = false; });
    }
  }

  // Strategic Water Levels beside the hydro share: one card per reservoir, hydro share in the header.
  private renderReservoirContext(): void {
    const reservoirs = this.currentReservoirs();
    if (!reservoirs || !this.energyBody) { this.reservoirContextEl?.remove(); return; }
    const el = this.reservoirContextEl ??= this.el('div', 'cdp-reservoir-context');
    el.replaceChildren();
    const hydro = this.pendingResilienceEnergyMix?.mixAvailable ? this.pendingResilienceEnergyMix.hydroShare : null;
    const head = this.el('div', 'cdp-reservoir-context-head');
    head.append(this.el('span', 'cdp-imagery-title', t('components.reservoirLevels.energyContext.heading')));
    if (hydro != null && hydro > 0) head.append(this.el('span', 'cdp-reservoir-context-hydro', t('components.reservoirLevels.energyContext.hydro', { share: Math.round(hydro) })));
    el.append(head, this.reservoirCards(reservoirs), this.el('p', 'cdp-economic-source', t('components.reservoirLevels.card.source')));
    if (!el.isConnected) this.energyBody.append(el);
  }

  private renderEnergyProfile(data: CountryEnergyProfileData): void {
    if (!this.energyBody) return;
    this.energyBody.replaceChildren();

    const sourceNotes: HTMLElement[] = [];
    if (!data.jodiOilAvailable) sourceNotes.push(this.el('p', 'cdp-economic-source', 'JODI oil data not supplied in this profile.'));
    if (!data.jodiGasAvailable) sourceNotes.push(this.el('p', 'cdp-economic-source', 'JODI gas data not supplied in this profile.'));
    if (!data.ieaStocksAvailable) sourceNotes.push(this.el('p', 'cdp-economic-source', 'IEA oil stocks data not supplied in this profile.'));

    // Feeds the server could not find for this country come back 'unavailable'; errors still render a note.
    const regionalFeeds = (data.regionalEnergyFeeds ?? []).filter(feed => feed.status !== 'unavailable');
    const hasAny = data.mixAvailable || data.jodiOilAvailable || data.ieaStocksAvailable
      || data.jodiGasAvailable || data.gasStorageAvailable || data.electricityAvailable
      || data.emberAvailable || data.sprAvailable || data.importShareAvailable
      || regionalFeeds.length > 0;

    if (!hasAny) {
      this.energyBody.append(this.makeEmpty('Energy data unavailable for this country.'), ...sourceNotes);
      this.renderAtlasExposure();
      return;
    }

    if (data.mixAvailable) {
      const segments: Array<{ label: string; color: string; value: number }> = [
        { label: 'Coal', color: '#6b6b6b', value: data.coalShare },
        { label: 'Oil', color: '#8B4513', value: data.oilShare },
        { label: 'Gas', color: '#D2691E', value: data.gasShare },
        { label: 'Nuclear', color: '#6A0DAD', value: data.nuclearShare },
        { label: 'Hydro', color: '#1E90FF', value: data.hydroShare },
        { label: 'Wind', color: '#87CEEB', value: data.windShare },
        { label: 'Solar', color: '#FFD700', value: data.solarShare },
        { label: 'Other renew', color: '#32CD32', value: Math.max(0, data.renewShare - data.windShare - data.solarShare - data.hydroShare) },
      ];

      const total = segments.reduce((s, seg) => s + seg.value, 0);
      const norm = total > 0 ? total : 1;

      const wrap = this.el('div', 'cdp-energy-donut-wrap');
      wrap.append(this.buildDonutSvg(segments, norm, 'Electricity\nMix'));
      const legend = this.el('div', 'cdp-energy-legend');
      for (const seg of segments) {
        const pct = (seg.value / norm) * 100;
        if (pct <= 0.5) continue;
        const row = this.el('div', 'cdp-energy-legend-row');
        const dot = this.el('span', 'cdp-energy-legend-dot');
        dot.style.background = seg.color;
        const label = this.el('span', '', `${seg.label}  ${Math.round(pct)}%`);
        row.append(dot, label);
        legend.append(row);
      }
      wrap.append(legend);
      this.energyBody.append(wrap);

      // mixYear is 0 when OWID reports no electricity mix for the country
      // (the proto zero-value stands in for null). Rendering "Data: 0 (OWID)"
      // reads as a real vintage, so label it unknown instead.
      const src = this.el('div', 'cdp-economic-source', data.mixYear > 0
        ? `Data: ${data.mixYear} (OWID)`
        : 'Data: year unavailable (OWID)');
      this.energyBody.append(src);
    }

    if (data.mixAvailable || data.importShareAvailable) {
      const importPct = data.importShare;
      let color = '#6b7280';
      let labelText = 'Unavailable';
      if (data.importShareAvailable) {
        labelText = importPct < 0 ? 'Net exporter' : `${Math.round(importPct)}%`;
        if (importPct > 60) color = '#ef4444';
        else if (importPct >= 30) color = '#f59e0b';
        else if (importPct > 0) color = '#22c55e';
      }
      const row = this.el('div', '');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:6px';
      if (data.importShareAvailable) {
        row.title = `${data.importShareSource}, ${data.importShareYear}`;
      }
      const label = this.el('span', 'cdp-economic-source', 'Import dependency:');
      const badge = this.el('span', '');
      badge.style.cssText = `background:${color};color:#fff;padding:1px 6px;border-radius:3px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))`;
      badge.textContent = labelText;
      row.append(label, badge);
      this.energyBody.append(row);
    }

    if (data.jodiOilAvailable) {
      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';
      section.append(this.el('div', 'cdp-subtitle', `Oil Product Supply (${data.jodiOilDataMonth})`));

      const table = this.el('table', '');
      table.style.cssText = 'width:100%;font-size:calc(11px * var(--wm-panel-effective-scale, 1));border-collapse:collapse';

      const thead = this.el('thead', '');
      const hr = this.el('tr', '');
      for (const h of ['Product', 'Demand', 'Imports']) {
        const th = this.el('th', '');
        th.textContent = h;
        th.style.cssText = 'text-align:left;color:#aaa;padding:2px 4px';
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);

      const tbody = this.el('tbody', '');
      const observed = new Set(data.jodiOilObservedMeasurements ?? []);
      const formatKbdValue = (value: number): string =>
        value === 0 ? '0 kbd' : `${Number(value.toFixed(1)).toLocaleString(getLocale())} kbd`;
      const fmtKbd = (value: number, path: string) => value > 0 || (value === 0 && observed.has(path)) ? formatKbdValue(value) : '\u2014';
      const rows: Array<{ label: string; key: string; demand: number; imports: number }> = [
        { label: 'Gasoline', key: 'gasoline', demand: data.gasolineDemandKbd, imports: data.gasolineImportsKbd },
        { label: 'Diesel', key: 'diesel', demand: data.dieselDemandKbd, imports: data.dieselImportsKbd },
        { label: 'Jet fuel', key: 'jet', demand: data.jetDemandKbd, imports: data.jetImportsKbd },
        { label: 'Liquefied petroleum gas', key: 'lpg', demand: data.lpgDemandKbd, imports: data.lpgImportsKbd },
      ];
      for (const r of rows) {
        const tr = this.el('tr', '');
        for (const val of [r.label, fmtKbd(r.demand, `${r.key}.demandKbd`), fmtKbd(r.imports, `${r.key}.importsKbd`)]) {
          const td = this.el('td', '');
          td.textContent = val;
          td.style.cssText = 'padding:2px 4px';
          tr.append(td);
        }
        tbody.append(tr);
      }
      if (data.crudeImportsKbd > 0 || (data.crudeImportsKbd === 0 && observed.has('crude.importsKbd'))) {
        const tr = this.el('tr', '');
        for (const val of ['Crude', '\u2014', formatKbdValue(data.crudeImportsKbd)]) {
          const td = this.el('td', '');
          td.textContent = val;
          td.style.cssText = 'padding:2px 4px';
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      section.append(table);
      section.append(this.el('div', 'cdp-economic-source', 'Source: JODI'));
      this.energyBody.append(section);
    }

    if (data.jodiGasAvailable) {
      // seed-jodi-gas publishes ONE month of TOTDEMO (dataMonth = YYYY-MM), so
      // TJ/36000 is bcm for that single month. Label it BCM/mo — annualizing
      // x12 would fabricate a season-free yearly figure from one data point.
      // Some countries (e.g. China) report JODI gas imports without TOTDEMO,
      // which arrives as 0; show "n/a" rather than a misleading "0 BCM/mo".
      const gasObserved = new Set(data.jodiGasObservedMeasurements ?? []);
      const rawBcmMonth = data.gasTotalDemandTj / 36000;
      const gasDemandText = data.gasTotalDemandTj > 0
        ? `${rawBcmMonth >= 1 ? Math.round(rawBcmMonth) : rawBcmMonth.toFixed(1)} BCM/mo`
        : gasObserved.has('totalDemandTj')
          ? '0 BCM/mo'
          : 'n/a';
      const lngShare = data.gasLngShare;
      const pipeShare = Math.max(0, 100 - lngShare);
      const lngColor = lngShare > 80 ? '#ef4444' : lngShare >= 40 ? '#f59e0b' : '#22c55e';

      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';
      const row = this.el('div', '');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:calc(12px * var(--wm-panel-effective-scale, 1))';

      const gasMonth = data.jodiGasDataMonth ? ` (${data.jodiGasDataMonth})` : '';
      const gasLabel = this.el('span', '', `Gas demand${gasMonth}: ${gasDemandText}`);
      const lngBadge = this.el('span', '');
      lngBadge.style.cssText = `background:${lngColor};color:#fff;padding:1px 5px;border-radius:3px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))`;
      lngBadge.textContent = `Liquefied natural gas ${lngShare.toFixed(0)}%`;
      const pipeBadge = this.el('span', '');
      pipeBadge.style.cssText = 'background:#6b7280;color:#fff;padding:1px 5px;border-radius:3px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))';
      pipeBadge.textContent = `Pipeline ${pipeShare.toFixed(0)}%`;

      row.append(gasLabel, lngBadge, pipeBadge);
      section.append(row);
      this.energyBody.append(section);
    }

    if (data.ieaStocksAvailable) {
      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';

      if (data.ieaNetExporter) {
        const msg = this.el('div', '');
        msg.style.cssText = 'color:#22c55e;font-size:calc(12px * var(--wm-panel-effective-scale, 1))';
        msg.textContent = 'IEA oil stocks: Net Exporter';
        section.append(msg);
      } else {
        const coverLabel = this.el('div', '');
        coverLabel.style.cssText = 'font-size:calc(12px * var(--wm-panel-effective-scale, 1));margin-bottom:4px;display:flex;align-items:center;gap:6px';
        const txt = this.el('span', '', `IEA Oil Stocks: ${data.ieaDaysOfCover} days of cover`);
        coverLabel.append(txt);

        if (data.ieaBelowObligation) {
          const warn = this.el('span', '');
          warn.style.cssText = 'background:#ef4444;color:#fff;padding:1px 5px;border-radius:3px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))';
          warn.textContent = 'Below 90-day obligation';
          coverLabel.append(warn);
        }
        section.append(coverLabel);

        const barOuter = this.el('div', '');
        barOuter.style.cssText = 'position:relative;width:100%;height:8px;border-radius:4px;background:#374151;overflow:visible';
        const fillPct = Math.min(data.ieaDaysOfCover / 180 * 100, 100);
        const fill = this.el('div', '');
        fill.style.cssText = `width:${fillPct}%;height:100%;background:#3b82f6;border-radius:4px`;
        const marker = this.el('div', '');
        marker.style.cssText = 'position:absolute;top:-2px;left:50%;width:2px;height:12px;background:#f59e0b;transform:translateX(-50%)';
        barOuter.append(fill, marker);
        section.append(barOuter);
      }
      if (data.ieaStocksDataMonth) {
        section.append(this.el('div', 'cdp-economic-source', `Source: IEA · ${data.ieaStocksDataMonth}`));
      }
      this.energyBody.append(section);
    }

    if (data.sprAvailable && data.sprRegime === 'government_spr' && !data.sprIeaMember) {
      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';
      const row = this.el('div', '');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:calc(12px * var(--wm-panel-effective-scale, 1))';
      const badge = this.el('span', '');
      badge.style.cssText = 'background:#3b82f6;color:#fff;padding:1px 6px;border-radius:3px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))';
      const capText = data.sprCapacityMb > 0 ? ` (${data.sprCapacityMb}Mb)` : '';
      badge.textContent = `Strategic Reserve: ${data.sprOperator || 'Government SPR'}${capText}`;
      row.append(badge);
      section.append(row);
      this.energyBody.append(section);
    } else if (data.sprAvailable && data.sprRegime === 'spare_capacity') {
      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';
      const muted = this.el('div', '');
      muted.style.cssText = 'color:#6b7280;font-size:calc(11px * var(--wm-panel-effective-scale, 1))';
      muted.textContent = 'Spare capacity producer (no formal SPR)';
      section.append(muted);
      this.energyBody.append(section);
    } else if (data.sprAvailable && data.sprRegime === 'none') {
      const note = this.el('div', 'cdp-economic-source');
      note.style.cssText += ';color:#ef4444;opacity:0.7';
      note.textContent = 'No known strategic petroleum reserve program';
      this.energyBody.append(note);
    }

    const hasLiveSignals = data.gasStorageAvailable || data.electricityAvailable;
    if (hasLiveSignals) {
      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';
      section.append(this.el('div', 'cdp-subtitle', 'Live Signals'));

      if (data.gasStorageAvailable) {
        const row = this.el('div', '');
        row.style.cssText = 'font-size:calc(12px * var(--wm-panel-effective-scale, 1));margin-bottom:4px';
        const deltaSign = data.gasStorageChange1d >= 0 ? '+' : '';
        // Trend 'unknown' means no consecutive gas day to diff; the RPC sends that change as 0.
        const delta = data.gasStorageTrend === 'unknown' ? '' : `${deltaSign}${data.gasStorageChange1d.toFixed(1)} pp today, `;
        row.textContent = `EU Gas Storage: ${data.gasStorageFillPct.toFixed(1)}% (${delta}${data.gasStorageTrend}) as of ${data.gasStorageDate}`;
        section.append(row);
      }

      if (data.electricityAvailable) {
        const row = this.el('div', '');
        row.style.cssText = 'font-size:calc(12px * var(--wm-panel-effective-scale, 1))';
        row.textContent = `Electricity: \u20AC${data.electricityPriceMwh.toFixed(1)}/MWh as of ${data.electricityDate}`;
        section.append(row);
      }
      this.energyBody.append(section);
    }

    if (data.emberAvailable) {
      const section = this.el('div', '');
      section.style.cssText = 'margin-top:10px';
      const monthLabel = data.emberDataMonth.trim() ? data.emberDataMonth : 'observation month not supplied';
      section.append(this.el('div', 'cdp-subtitle', `Monthly Generation Mix (${monthLabel})`));

      const segments: Array<{ label: string; color: string; value: number }> = [
        { label: 'Fossil', color: '#8B4513', value: data.emberFossilShare },
        { label: 'Renewable', color: '#22c55e', value: data.emberRenewShare },
        { label: 'Nuclear', color: '#6A0DAD', value: data.emberNuclearShare },
      ];
      const total = segments.reduce((acc, seg) => acc + seg.value, 0);
      const norm = total > 0 ? total : 1;

      const wrap = this.el('div', 'cdp-energy-donut-wrap');
      wrap.append(this.buildDonutSvg(segments, norm, 'Monthly\nMix'));
      const legend = this.el('div', 'cdp-energy-legend');
      for (const seg of segments) {
        const pct = (seg.value / norm) * 100;
        if (pct <= 0.5) continue;
        const row = this.el('div', 'cdp-energy-legend-row');
        const dot = this.el('span', 'cdp-energy-legend-dot');
        dot.style.background = seg.color;
        const label = this.el('span', '', `${seg.label}  ${Math.round(pct)}%`);
        row.append(dot, label);
        legend.append(row);
      }
      wrap.append(legend);
      section.append(wrap);

      if (data.emberCoalShare > 0 || data.emberGasShare > 0) {
        const breakdown = this.el('div', '');
        breakdown.style.cssText = 'font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#aaa;margin-top:4px';
        const parts: string[] = [];
        const fossilR = Math.round(data.emberFossilShare);
        let coalR = Math.round(data.emberCoalShare);
        let gasR = Math.round(data.emberGasShare);
        // Fossil may include oil-burn and other minor categories not surfaced as separate shares;
        // allocate the residual to "Other" so the breakdown sums to the Fossil legend value (see #2971).
        // If independent rounding pushes coal+gas above fossilR, trim the larger of the two so
        // the breakdown never sums above the Fossil legend.
        const overshoot = (coalR + gasR) - fossilR;
        if (overshoot > 0) {
          if (coalR >= gasR) coalR -= overshoot;
          else gasR -= overshoot;
        }
        const otherR = fossilR - coalR - gasR;
        if (coalR > 0) parts.push(`Coal ${coalR}%`);
        if (gasR > 0) parts.push(`Gas ${gasR}%`);
        if (otherR > 0) parts.push(`Other ${otherR}%`);
        breakdown.textContent = `Fossil breakdown: ${parts.join(', ')}`;
        section.append(breakdown);
      }

      if (data.emberDemandTwh > 0) {
        const demand = this.el('div', '');
        demand.style.cssText = 'font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#aaa;margin-top:2px';
        demand.textContent = `Total demand: ${data.emberDemandTwh.toFixed(1)} TWh`;
        section.append(demand);
      }

      section.append(this.el('div', 'cdp-economic-source', 'Source: Ember Climate (monthly)'));
      this.energyBody!.append(section);
    }

    if (regionalFeeds.length) this.energyBody.append(this.renderRegionalEnergyFeeds(regionalFeeds));

    if (data.jodiOilAvailable || data.jodiGasAvailable) {
      this.energyBody.append(this.renderShockScenarioWidget());
    }

    this.energyBody.append(...sourceNotes);
    this.renderAtlasExposure();
  }

  private renderRegionalEnergyFeeds(feeds: RegionalEnergyFeed[]): HTMLElement {
    const section = this.el('div', 'cdp-regional-energy');
    section.append(this.el('div', 'cdp-subtitle', 'National energy data'));
    for (const feed of feeds) {
      const rows = regionalSeriesRows(feed);
      const details = this.el('details', 'cdp-regional-energy-feed');
      details.open = rows.length > 0 && rows.length <= 10;
      const summary = this.el('summary');
      summary.append(this.el('span', 'cdp-regional-energy-name', regionalFeedTitle(feed)));
      const facts = [regionalLatestPeriod(feed), rows.length ? `${rows.length} series` : ''].filter(Boolean);
      if (facts.length) summary.append(this.el('span', 'cdp-regional-energy-meta', facts.join(' · ')));
      const note = regionalFeedStatusNote(feed.status);
      if (note) summary.append(this.el('span', 'cdp-regional-energy-note', note));
      details.append(summary);

      if (rows.length) {
        const table = this.el('table', 'cdp-maritime-table cdp-regional-energy-table');
        // The summary already names the latest date; repeat it per row only when rows differ or lag.
        const showDate = rows.some(row => row.stale) || new Set(rows.map(row => row.period)).size > 1;
        const headRow = this.el('tr');
        for (const heading of ['Series', 'Latest', 'Change', ...(showDate ? ['Date'] : [])]) headRow.append(this.el('th', '', heading));
        const thead = this.el('thead');
        thead.append(headRow);
        const tbody = this.el('tbody');
        for (const row of rows) {
          const tr = this.el('tr', row.stale ? 'cdp-regional-energy-stale' : '');
          if (row.stale) tr.title = 'Not updated recently';
          const label = this.el('td', '', row.label);
          if (row.detail) label.append(this.el('div', 'cdp-regional-energy-detail', row.detail));
          const change = this.el('td', 'cdp-regional-energy-change', row.change);
          if (row.changeTitle) change.title = row.changeTitle;
          tr.append(label, this.el('td', 'cdp-regional-energy-value', row.latest), change);
          if (showDate) tr.append(this.el('td', '', row.stale ? `${row.period} · not recent` : row.period));
          tbody.append(tr);
        }
        table.append(thead, tbody);
        const scroll = this.el('div', 'cdp-regional-energy-scroll');
        scroll.append(table);
        details.append(scroll);
      }

      const source = this.el('div', 'cdp-economic-source', 'Source: ');
      const link = this.el('a', '', regionalFeedTitle(feed));
      link.href = feed.sourceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      source.append(link);
      details.append(source);
      section.append(details);
    }
    return section;
  }

  private renderAtlasExposure(hostRefresh = false): void {
    if (!this.energyBody) return;
    const iso2 = this.currentCode;
    if (!iso2 || iso2.length !== 2) return;
    if (this.source?.mode === 'host') {
      if (hostRefresh) this.hostedAtlasRead = this.loadHostedAtlas(iso2, ++this.atlasRevision, this.signal);
      return;
    }
    const signal = this.signal;
    const revision = ++this.atlasRevision;

    // Late-import so non-energy variants can tree-shake these modules at
    // build time if the Atlas panels aren't bundled. Static imports are
    // safe here because all four stores are pure client caches.
    Promise.all([
      import('@/shared/pipeline-registry-store'),
      import('@/shared/pipeline-duplicates'),
    ]).then(async ([{ ensurePipelineRegistriesHydrated }, { excludeWholePipelineDuplicates }]) => {
      if (signal.aborted || this.signal !== signal || this.currentCode !== iso2 || this.atlasRevision !== revision) return;
      const { gas, oil } = await ensurePipelineRegistriesHydrated() as {
        gas: { pipelines?: Record<string, { fromCountry?: string; toCountry?: string; transitCountries?: string[]; name?: string; id?: string }> } | undefined;
        oil: { pipelines?: Record<string, { fromCountry?: string; toCountry?: string; transitCountries?: string[]; name?: string; id?: string }> } | undefined;
      };
      if (signal.aborted || this.signal !== signal || this.currentCode !== iso2 || this.atlasRevision !== revision) return;
      const touches = (p: { fromCountry?: string; toCountry?: string; transitCountries?: string[] }): boolean =>
        p.fromCountry === iso2 || p.toCountry === iso2 ||
        (Array.isArray(p.transitCountries) && p.transitCountries.includes(iso2));
      const pipes = [
        ...excludeWholePipelineDuplicates(Object.values(gas?.pipelines ?? {})).filter(touches),
        ...excludeWholePipelineDuplicates(Object.values(oil?.pipelines ?? {})).filter(touches),
      ];
      if (pipes.length > 0) {
        this.appendAtlasRow(
          `Pipelines touching ${iso2}`,
          `${pipes.length} pipeline${pipes.length === 1 ? '' : 's'}`,
          pipes.map(p => ({
            id: p.id || '',
            label: p.name || p.id || '',
            event: 'energy:open-pipeline-detail',
            detail: { pipelineId: p.id },
          })),
        );
      }
    }).catch(() => {});

    import('@/shared/storage-facility-registry-store').then(async ({ ensureStorageFacilityRegistryHydrated }) => {
      if (signal.aborted || this.signal !== signal || this.currentCode !== iso2 || this.atlasRevision !== revision) return;
      const { registry } = await ensureStorageFacilityRegistryHydrated() as {
        registry: { facilities?: Record<string, { country?: string; name?: string; id?: string }> } | undefined;
      };
      if (signal.aborted || this.signal !== signal || this.currentCode !== iso2 || this.atlasRevision !== revision) return;
      const facilities = Object.values(registry?.facilities ?? {}).filter(f => f.country === iso2);
      if (facilities.length > 0) {
        this.appendAtlasRow(
          `Storage in ${iso2}`,
          `${facilities.length} facilit${facilities.length === 1 ? 'y' : 'ies'}`,
          facilities.map(f => ({
            id: f.id || '',
            label: f.name || f.id || '',
            event: 'energy:open-storage-facility-detail',
            detail: { facilityId: f.id },
          })),
        );
      }
    }).catch(() => {});

    import('@/shared/fuel-shortage-registry-store').then(({ getCachedFuelShortageRegistry }) => {
      if (signal.aborted || this.signal !== signal || this.currentCode !== iso2 || this.atlasRevision !== revision) return;
      const { registry } = getCachedFuelShortageRegistry() as {
        registry: { shortages?: Record<string, { country?: string; product?: string; severity?: string; id?: string; shortDescription?: string; resolvedAt?: string | null }> } | undefined;
      };
      // Exclude resolved shortages — the drill-down counts ACTIVE crises
      // per country, and rendering resolved rows as active inflates the
      // confirmed/watch severity line. Classifier writes resolvedAt on
      // resolution; raw seed uses null.
      const shortages = Object.values(registry?.shortages ?? {})
        .filter(s => s.country === iso2 && !s.resolvedAt);
      if (shortages.length > 0) {
        const confirmedCount = shortages.filter(s => s.severity === 'confirmed').length;
        const severityLine = confirmedCount > 0
          ? `${confirmedCount} confirmed · ${shortages.length - confirmedCount} watch`
          : `${shortages.length} watch`;
        this.appendAtlasRow(
          `Fuel shortages in ${iso2}`,
          severityLine,
          shortages.map(s => ({
            id: s.id || '',
            label: `${s.product || ''} — ${s.shortDescription || ''}`.trim(),
            event: 'energy:open-fuel-shortage-detail',
            detail: { shortageId: s.id },
          })),
        );
      }
    }).catch(() => {});

    // Disruptions filter (plan §R/#5 decision B). The seeded registry carries
    // denormalised `countries[]` on every event, populated from the referenced
    // pipeline or storage facility. We fetch the full list once (no asset
    // filter) and narrow client-side; the bootstrap payload already contains
    // the registry so this is usually cache-hot. If the RPC round-trip returns
    // nothing, we silently skip — CountryDeepDive is not the primary
    // disruption surface (EnergyDisruptionsPanel is), so an empty row is
    // preferable to a spurious error.
    this.loadDisruptionsForCountry(iso2, revision);
  }

  private async loadHostedAtlas(code: string, revision: number, signal: AbortSignal): Promise<void> {
    const source = this.source!;
    const results = await Promise.allSettled([
      source.supply.listPipelines({ commodityType: '' }, { signal }),
      source.supply.listStorageFacilities({ facilityType: '' }, { signal }),
      source.supply.listFuelShortages({ country: '', product: '', severity: '' }, { signal }),
    ]);
    if (signal.aborted || this.signal !== signal || this.currentCode !== code || this.atlasRevision !== revision) return;
    this.hostedAtlasBody?.replaceChildren();
    const [pipelines, facilities, shortages] = results;
    const previous = this.hostedAtlas?.code === code && this.hostedAtlas.signal === signal ? this.hostedAtlas : null;
    const canRetain = (result: PromiseSettledResult<unknown>) => !(result.status === 'rejected' && result.reason instanceof CountrySectionError && result.reason.state === 'locked');
    const data = this.hostedAtlas = { code, signal,
      pipelines: pipelines.status === 'fulfilled' && Array.isArray(pipelines.value.pipelines) && (!pipelines.value.upstreamUnavailable || pipelines.value.pipelines.length) ? pipelines.value : canRetain(pipelines) ? previous?.pipelines : undefined,
      facilities: facilities.status === 'fulfilled' && Array.isArray(facilities.value.facilities) && (!facilities.value.upstreamUnavailable || facilities.value.facilities.length) ? facilities.value : canRetain(facilities) ? previous?.facilities : undefined,
      shortages: shortages.status === 'fulfilled' && Array.isArray(shortages.value.shortages) && (!shortages.value.upstreamUnavailable || shortages.value.shortages.length) ? shortages.value : canRetain(shortages) ? previous?.shortages : undefined,
    };
    const pipes = data.pipelines?.pipelines.filter(p => p.fromCountry === code || p.toCountry === code || p.transitCountries.includes(code)) ?? [];
    const stores = data.facilities?.facilities.filter(f => f.country === code) ?? [];
    const crises = data.shortages?.shortages.filter(s => s.country === code && !s.resolvedAt) ?? [];
    const confirmed = crises.filter(s => s.severity === 'confirmed').length;
    if (data.shortages && !data.shortages.upstreamUnavailable && crises.length === 0) this.hostedAtlasBody?.append(this.makeEmpty(`No active fuel shortages in ${code} in the loaded registry.`));
    this.appendAtlasRow(`Pipelines touching ${code}`, `${pipes.length} pipeline${pipes.length === 1 ? '' : 's'}`, pipes.map(p => ({ id: p.id, label: p.name, event: 'energy:open-pipeline-detail', detail: { pipelineId: p.id } })));
    this.appendAtlasRow(`Storage in ${code}`, `${stores.length} facilit${stores.length === 1 ? 'y' : 'ies'}`, stores.map(f => ({ id: f.id, label: f.name, event: 'energy:open-storage-facility-detail', detail: { facilityId: f.id } })));
    this.appendAtlasRow(`Fuel shortages in ${code}`, confirmed ? `${confirmed} confirmed · ${crises.length - confirmed} watch` : `${crises.length} watch`, crises.map(s => ({ id: s.id, label: `${s.product} — ${s.shortDescription}`, event: 'energy:open-fuel-shortage-detail', detail: { shortageId: s.id } })));
    for (const [label, available, result] of [['Pipeline', data.pipelines, pipelines], ['Storage', data.facilities, facilities], ['Fuel shortage', data.shortages, shortages]] as const) {
      if (available?.upstreamUnavailable) this.hostedAtlasBody?.append(this.makeEmpty(`${label} Atlas coverage is partial. Counts include only loaded observations.`));
      if (!available || result.status === 'rejected' || (result.status === 'fulfilled' && result.value.upstreamUnavailable && !available.upstreamUnavailable)) this.hostedAtlasBody?.append(this.makeEmpty(`${label} Atlas ${result.status === 'rejected' && result.reason instanceof CountrySectionError && result.reason.state === 'locked' ? 'data is not authorized by this connection' : 'data unavailable'}. ${available ? 'Previously loaded Atlas observations remain visible.' : 'Other loaded observations remain visible.'}`));
    }
    await this.loadDisruptionsForCountry(code, revision);
  }

  public getAtlasSelection() {
    return this.atlasSelection ? { ...this.atlasSelection, renderedText: this.content.querySelector<HTMLElement>('[data-country-atlas-detail]')?.innerText.slice(0, 6000) ?? '' } : null;
  }

  public async openAtlasDetail(type: 'pipeline' | 'storage' | 'shortage', id: string): Promise<void> {
    const data = this.hostedAtlas;
    const code = this.currentCode;
    const signal = this.signal;
    if (!code || signal.aborted || this.outputClose) throw new Error('Country Atlas data is not ready.');
    const website = this.source?.mode !== 'host';
    if (!website && (!data || data.code !== code || data.signal !== signal)) throw new Error('Country Atlas data is not ready.');
    const outputController = new AbortController();
    const source = this.source ?? (await import('@/services/country-brief-source')).createWebsiteCountryBriefSource();
    const client = source.atlas(code, AbortSignal.any([signal, outputController.signal]));
    const shell = this.content.querySelector<HTMLElement>('.cdp-shell')!;
    const scrollTop = this.content.scrollTop;
    const selection = { type, id };
    let detailPanel: import('./Panel').Panel;
    let show: () => Promise<void>;
    if (type === 'pipeline') {
      const rows = data?.pipelines?.pipelines.filter(p => p.fromCountry === code || p.toCountry === code || p.transitCountries.includes(code));
      if (!website && !rows?.some(p => p.id === id)) throw new Error('Pipeline is not in this country.');
      const { PipelineStatusPanel } = await import('./PipelineStatusPanel');
      const panel = new PipelineStatusPanel(client); detailPanel = panel;
      show = website ? () => panel.presentCountryDetail(code, id) : () => panel.presentDetail({ ...data!.pipelines!, pipelines: rows! }, id);
    } else if (type === 'storage') {
      const rows = data?.facilities?.facilities.filter(f => f.country === code);
      if (!website && !rows?.some(f => f.id === id)) throw new Error('Storage facility is not in this country.');
      const { StorageFacilityMapPanel } = await import('./StorageFacilityMapPanel');
      const panel = new StorageFacilityMapPanel(client); detailPanel = panel;
      show = website ? () => panel.presentCountryDetail(code, id) : () => panel.presentDetail({ ...data!.facilities!, facilities: rows! }, id);
    } else {
      const rows = data?.shortages?.shortages.filter(s => s.country === code && !s.resolvedAt);
      if (!rows?.some(s => s.id === id)) throw new Error('Fuel shortage is not active in this country.');
      const { FuelShortagePanel } = await import('./FuelShortagePanel');
      const panel = new FuelShortagePanel(client); detailPanel = panel;
      show = () => panel.presentDetail({ ...data!.shortages!, shortages: rows }, id);
    }
    if (signal.aborted || this.signal !== signal || this.currentCode !== code || this.outputClose) { detailPanel.destroy(); return; }
    const output = this.el('div', 'cdp-atlas-output');
    output.dataset.countryAtlasDetail = type;
    const back = this.el('button', 'cdp-action-btn', 'Back to country');
    back.addEventListener('click', () => this.outputClose?.());
    output.addEventListener('click', event => {
      if (!(event.target instanceof Element) || !closestEventTarget(event.target, '.pp-drawer-close, .sf-drawer-close, .fs-drawer-close, .panel-close-btn')) return;
      event.stopImmediatePropagation();
      this.outputClose?.();
    }, true);
    output.append(back, detailPanel.getElement());
    this.atlasSelection = selection;
    this.outputClose = () => {
      outputController.abort(); detailPanel.destroy(); output.remove(); shell.hidden = false; this.outputClose = null; this.atlasSelection = null;
      this.content.scrollTop = scrollTop;
    };
    shell.hidden = true; this.content.append(output); this.content.scrollTop = 0; back.focus();
    try {
      await show();
    } catch (error) {
      if (this.atlasSelection === selection) this.outputClose?.();
      throw error;
    }
  }

  private async loadDisruptionsForCountry(iso2: string, revision = this.atlasRevision): Promise<void> {
    const abortSignal = this.signal;
    try {
      // Thread the panel's `signal` into the fetch shim so a country
      // switch or panel close cancels the in-flight request, not just
      // discards the result via the `this.currentCode !== iso2` guard
      // below. Codex P2 on PR #3377.
      const client = this.source?.supply ?? new SupplyChainServiceClient(getRpcBaseUrl(), {
        fetch: (input, init) => globalThis.fetch(input, { ...(init ?? {}), signal: abortSignal }),
      });
      const res = await client.listEnergyDisruptions({
        assetId: '',
        assetType: '',
        ongoingOnly: false,
      }, { signal: abortSignal });
      if (!res || !Array.isArray(res.events) || abortSignal.aborted || this.signal !== abortSignal || this.currentCode !== iso2 || this.atlasRevision !== revision) return;
      const events = res.events.filter(e =>
        Array.isArray(e.countries) && e.countries.includes(iso2),
      );
      if (events.length === 0) return;
      const ongoing = events.filter(e => !e.endAt).length;
      const summary = ongoing > 0
        ? `${ongoing} ongoing · ${events.length - ongoing} resolved`
        : `${events.length} resolved`;
      this.appendAtlasRow(
        `Energy disruptions in ${iso2}`,
        summary,
        events.map(e => ({
          id: e.id,
          // Clamp long descriptions (some registry entries run 100-200
          // chars, e.g. OFAC designation paragraphs) so the row layout
          // stays compact. 80-char limit + ellipsis. Codex P2 on PR #3377.
          label: truncateDisruptionLabel(e.eventType, e.shortDescription),
          // Event type mirrors the existing asset-detail events (pipeline /
          // storage) because disruptions reference the underlying asset; the
          // panel-layout listener routes to the matching asset panel.
          event: e.assetType === 'storage'
            ? 'energy:open-storage-facility-detail'
            : 'energy:open-pipeline-detail',
          // Emit ONLY the {pipelineId, facilityId} the drawers consume today
          // (see PipelineStatusPanel.openDetailHandler and
          // StorageFacilityMapPanel.claimStorageClick). Previously this detail included a
          // `highlightEventId` that no receiver read — Codex P2 flagged the
          // misleading API surface. Clicking a row jumps to the asset
          // drawer; the user sees the full per-asset timeline and locates
          // the event visually. Re-add `highlightEventId` here and in
          // EnergyDisruptionsPanel's dispatchOpenAsset only when the
          // drawer panels ship matching consumer code.
          detail: e.assetType === 'storage'
            ? { facilityId: e.assetId }
            : { pipelineId: e.assetId },
        })),
      );
    } catch {
      // Silent — disruptions row is supplementary; failures elsewhere
      // surface via the dedicated EnergyDisruptionsPanel. Abort errors
      // from signal cancellation are also swallowed here intentionally.
    }
  }

  private appendAtlasRow(
    title: string,
    summary: string,
    items: Array<{ id: string; label: string; event: string; detail: Record<string, string | undefined> }>,
  ): void {
    const body = this.hostedAtlasBody ?? this.energyBody;
    if (!body || items.length === 0) return;
    const section = this.el('div', '');
    section.style.cssText = 'margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.06)';
    const header = this.el('div', '');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px';
    header.append(this.el('div', 'cdp-subtitle', title));
    header.append(this.el('div', 'cdp-economic-source', summary));
    section.append(header);
    for (const it of items.slice(0, 5)) {
      const row = this.el('button', 'cdp-action-btn');
      row.style.cssText = 'font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#ddd;padding:2px 0;cursor:pointer';
      row.textContent = it.label || it.id;
      row.addEventListener('click', () => {
        if (!it.id) return;
        if (this.source?.mode === 'host' || it.event === 'energy:open-pipeline-detail' || it.event === 'energy:open-storage-facility-detail') {
          const type = it.event === 'energy:open-pipeline-detail' ? 'pipeline' : it.event === 'energy:open-storage-facility-detail' ? 'storage' : 'shortage';
          const id = it.detail.pipelineId ?? it.detail.facilityId ?? it.detail.shortageId ?? it.id;
          void this.openAtlasDetail(type, id).catch(() => showToast('Atlas detail is not available. Please retry.'));
          return;
        }
        try {
          window.dispatchEvent(new CustomEvent(it.event, { detail: it.detail }));
        } catch { /* Non-browser runtime no-op */ }
      });
      section.append(row);
    }
    if (items.length > 5) {
      const more = this.el('div', 'cdp-economic-source', `+${items.length - 5} more`);
      section.append(more);
    }
    body.append(section);
  }

  private buildDonutSvg(
    segments: Array<{ label: string; color: string; value: number }>,
    norm: number,
    centerText: string,
  ): HTMLElement {
    const size = 120;
    const r = 46;
    const stroke = 18;
    const cx = size / 2;
    const cy = size / 2;
    const circ = 2 * Math.PI * r;

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);

    let offset = 0;
    for (const seg of segments) {
      const pct = (seg.value / norm) * 100;
      if (pct <= 0.5) continue;
      const dash = (pct / 100) * circ;
      const gap = circ - dash;
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', String(cx));
      circle.setAttribute('cy', String(cy));
      circle.setAttribute('r', String(r));
      circle.setAttribute('fill', 'none');
      circle.setAttribute('stroke', seg.color);
      circle.setAttribute('stroke-width', String(stroke));
      circle.setAttribute('stroke-dasharray', `${dash} ${gap}`);
      circle.setAttribute('stroke-dashoffset', String(-offset));
      svg.append(circle);
      offset += dash;
    }

    const wrap = this.el('div', 'cdp-energy-donut');
    wrap.append(svg);
    const label = this.el('div', 'cdp-energy-donut-label');
    label.textContent = centerText;
    wrap.append(label);
    return wrap;
  }

  private renderShockScenarioWidget(): HTMLElement {
    const wrapper = this.el('div', '');
    wrapper.style.cssText = 'margin-top:12px;border-top:1px solid #374151;padding-top:10px';
    // syncCountryPremiumSectionsAccess swaps this element when access changes.
    this.shockScenarioWidget = wrapper;

    const title = this.el('div', 'cdp-subtitle', 'Shock Scenario');
    wrapper.append(title);

    if (!this.canRequestPremium()) {
      const gateEl = this.makeProLocked('Upgrade to PRO for energy shock scenarios');
      gateEl.addEventListener('click', () => trackGateHit('energy-shock-scenario'), { once: true });
      wrapper.append(gateEl);
      return wrapper;
    }

    const controls = this.el('div', '');
    controls.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px';

    const chokepointSelect = this.el('select', '') as HTMLSelectElement;
    chokepointSelect.style.cssText = 'background:#1f2937;color:#e5e7eb;border:1px solid #374151;border-radius:4px;padding:3px 6px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))';
    const chopkpts: Array<[string, string]> = [['hormuz_strait', 'Strait of Hormuz'], ['malacca_strait', 'Strait of Malacca'], ['suez', 'Suez Canal'], ['bab_el_mandeb', 'Bab el-Mandeb']];
    for (const [cpValue, cpLabel] of chopkpts) {
      const opt = this.el('option', '') as HTMLOptionElement;
      opt.value = cpValue;
      opt.textContent = cpLabel;
      chokepointSelect.append(opt);
    }

    const disruptionSelect = this.el('select', '') as HTMLSelectElement;
    disruptionSelect.style.cssText = 'background:#1f2937;color:#e5e7eb;border:1px solid #374151;border-radius:4px;padding:3px 6px;font-size:calc(11px * var(--wm-panel-effective-scale, 1))';
    for (const pct of [25, 50, 75, 100]) {
      const opt = this.el('option', '') as HTMLOptionElement;
      opt.value = String(pct);
      opt.textContent = `${pct}% disruption`;
      disruptionSelect.append(opt);
    }

    const fuelModeSelect = this.el('select', '') as HTMLSelectElement;
    fuelModeSelect.style.cssText = disruptionSelect.style.cssText;
    for (const [val, label] of [['oil', 'Oil'], ['gas', 'Gas (liquefied natural gas)'], ['both', 'Both']] as const) {
      const opt = this.el('option', '') as HTMLOptionElement;
      opt.value = val;
      opt.textContent = label;
      fuelModeSelect.append(opt);
    }

    const computeBtn = this.el('button', 'cdp-action-btn') as HTMLButtonElement;
    computeBtn.type = 'button';
    computeBtn.textContent = 'Compute';
    computeBtn.style.cssText += ';font-size:calc(11px * var(--wm-panel-effective-scale, 1));padding:3px 8px';

    const coverageBadge = this.el('span', '');
    coverageBadge.style.cssText = 'display:none;font-size:calc(10px * var(--wm-panel-effective-scale, 1));padding:2px 5px;border-radius:3px;font-weight:600';

    controls.append(chokepointSelect, disruptionSelect, fuelModeSelect, computeBtn, coverageBadge);
    wrapper.append(controls);

    const resultArea = this.el('div', '');
    resultArea.style.cssText = 'margin-top:8px';
    wrapper.append(resultArea);

    computeBtn.addEventListener('click', () => {
      const code = this.currentCode;
      if (!code) return;
      const chokepoint = chokepointSelect.value;
      const disruption = parseInt(disruptionSelect.value, 10);

      resultArea.replaceChildren();
      const loading = this.el('div', 'cdp-economic-source', 'Computing\u2026');
      resultArea.append(loading);
      computeBtn.disabled = true;
      coverageBadge.style.display = 'none';
      coverageBadge.textContent = '';

      const url = (this.source?.mode === 'host' ? (path: string) => `https://www.worldmonitor.app${path}` : toApiUrl)(`/api/intelligence/v1/compute-energy-shock?country_code=${encodeURIComponent(code)}&chokepoint_id=${encodeURIComponent(chokepoint)}&disruption_pct=${disruption}&fuel_mode=${encodeURIComponent(fuelModeSelect.value)}`);
      (this.source?.fetch ?? premiumFetch)(url, { signal: this.signal })
        .then((r) => { if (!r.ok) throw new Error('Scenario unavailable'); return r.json(); })
        .then((result) => result as ComputeEnergyShockScenarioResponse)
        .then((result) => {
          resultArea.replaceChildren();
          if (result.gasImpact || (result.gasSensitivity && !SUPPORTED_GAS_MODEL_BASES.has(result.gasSensitivity.modelBasis))) {
            resultArea.append(this.el('div', 'cdp-economic-source', 'Gas scenario uses an outdated model. Retry after the cached response expires.'));
            return;
          }
          resultArea.append(this.renderShockResult(result));
          const lvl = result.coverageLevel ?? '';
          if (lvl) {
            const colors: Record<string, string> = {
              full: 'background:#15803d;color:#dcfce7',
              partial: 'background:#b45309;color:#fef3c7',
              unsupported: 'background:#b91c1c;color:#fee2e2',
            };
            coverageBadge.style.cssText = `display:inline-block;font-size:calc(10px * var(--wm-panel-effective-scale, 1));padding:2px 5px;border-radius:3px;font-weight:600;${colors[lvl] ?? ''}`;
            coverageBadge.textContent = lvl;
          } else {
            coverageBadge.style.display = 'none';
          }
        })
        .catch(() => {
          resultArea.replaceChildren();
          resultArea.append(this.el('div', 'cdp-economic-source', 'Failed to compute scenario.'));
        })
        .finally(() => {
          computeBtn.disabled = false;
        });
    });

    return wrapper;
  }

  /**
   * The two Gulf crude shares the oil scenario reports: the pre-crisis
   * baseline (12 months before the Hormuz crisis, or the annual fallback),
   * which the product table and cover use, and current flows beside it.
   */
  private renderCrudeShareBaselines(result: ComputeEnergyShockScenarioResponse): HTMLElement | null {
    const pre = result.preCrisisBaseline;
    const cur = result.currentFlows;
    if (!pre && !cur) return null;
    const limitations = result.limitations ?? [];
    // Oil-specific: in "both" mode gas data alone makes dataAvailable true.
    const modeled = result.dataAvailable && result.jodiOilCoverage && result.comtradeCoverage
      && !limitations.some((l) => l.includes('effective cover are not modeled'));
    // Shares are route-adjusted (Gulf share x the chokepoint's route factor);
    // only Hormuz carries every Gulf barrel.
    const shareLabel = result.chokepointId === 'hormuz_strait' ? 'Gulf crude' : 'Gulf crude on this route';
    // English like the sentence around it, whose other branch prints a Gregorian year.
    const monthLabel = (m: string): string => {
      const [y, mo] = m.split('-').map(Number);
      return y && mo ? new Date(Date.UTC(y, mo - 1, 1)).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : m;
    };
    const span = (b: CrudeShareBaseline): string => b.basis === 'comtrade_annual'
      ? `${b.fromMonth.slice(0, 4)} annual`
      : `${monthLabel(b.fromMonth)}–${monthLabel(b.toMonth)}`;
    const kbd = (v: number): string => Math.round(v).toLocaleString('en-US');
    // Current flows count Gulf-origin crude already loading at Yanbu or
    // Fujairah and get no bypass recovery, so on Hormuz they are an upper bound.
    const figures = (b: CrudeShareBaseline, current = false): string => {
      const loss = !modeled
        ? 'loss not modeled'
        : b.crudeLossAfterBypassKbd != null
          ? `${kbd(b.crudeLossKbd)} kbd lost before bypass, ${kbd(b.crudeLossAfterBypassKbd)} kbd after`
          : current && result.chokepointId === 'hormuz_strait'
            ? `up to ${kbd(b.crudeLossKbd)} kbd lost (no bypass recovery)`
            : `${kbd(b.crudeLossKbd)} kbd lost`;
      return `${(b.gulfCrudeShare * 100).toFixed(1)}% ${shareLabel}, ${loss}`;
    };
    const wrap = this.el('div', 'cdp-shock-baselines');
    wrap.style.cssText = 'font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#d1d5db;margin-bottom:6px;line-height:1.5';
    wrap.append(this.el('div', 'cdp-shock-baseline', pre ? `Pre-crisis (${span(pre)}): ${figures(pre)}` : 'Pre-crisis: not available'));
    // The server names why current flows are missing (series not seeded yet,
    // or too few filings); an absent figure alone proves neither.
    const curReason = limitations.find((l) => l.startsWith('Current flows unavailable for '))
      ?.replace(/^Current flows unavailable for [A-Z]{2}: /, '').replace(/\.$/, '');
    const curRow = this.el('div', 'cdp-shock-baseline', cur
      ? `Current flows (${span(cur)}): ${figures(cur, true)}`
      : `Current flows: not available${curReason ? ` (${curReason})` : ''}`);
    curRow.style.color = '#9ca3af';
    wrap.append(curRow);
    if (pre && modeled && result.products.length > 0) {
      const note = this.el('div', 'cdp-shock-baseline-note', pre.crudeLossAfterBypassKbd != null
        ? 'Product deficits and cover below use the pre-crisis mix after bypass rerouting (Yanbu, Fujairah, Ceyhan).'
        : 'Product deficits and cover below use the pre-crisis mix.');
      note.style.color = '#6b7280';
      wrap.append(note);
    }
    return wrap;
  }

  /**
   * Importers outside the IEA: the month-end stocks they report to JODI, never
   * IEA cover. Cover days are shown only when the oil loss was modeled.
   */
  private renderReportedStocks(result: ComputeEnergyShockScenarioResponse): HTMLElement | null {
    const s = result.reportedStocks;
    if (!s || result.ieaStocksCoverage) return null;
    // stockDays is present exactly when the stocks were applied, so a modeled
    // cover of 0 days still reads as modeled.
    const oilModeled = result.dataAvailable && result.jodiOilCoverage && result.comtradeCoverage && s.stockDays != null
      && result.effectiveCoverDays >= 0
      && !(result.limitations ?? []).some((l) => l.includes('effective cover are not modeled'));
    const text = oilModeled
      ? `Stock cover (JODI-reported, not IEA data): ~${result.effectiveCoverDays} days under this scenario (crude ${s.crudeMb.toFixed(1)} + products ${s.productsMb.toFixed(1)} = ${s.totalMb.toFixed(1)} M bbl at the end of ${s.month}, about ${s.stockDays} days of crude imports)`
      : `Oil stocks (JODI-reported, not IEA data): ${s.totalMb.toFixed(1)} M bbl at the end of ${s.month}; cover not modeled for this scenario`;
    const row = this.el('div', 'cdp-economic-source cdp-shock-reported-stocks', text);
    row.style.cssText += ';margin-bottom:4px';
    return row;
  }

  private renderShockResult(result: ComputeEnergyShockScenarioResponse): HTMLElement {
    const container = this.el('div', '');

    if (!result.dataAvailable && !result.gasSensitivity?.dataAvailable) {
      // Measured Gulf shares and reported stocks are still worth showing when the loss is not.
      const shares = this.renderCrudeShareBaselines(result);
      if (shares) container.append(shares);
      const reserve = this.renderReportedStocks(result);
      if (reserve) container.append(reserve);
      container.append(this.el('div', 'cdp-economic-source', result.assessment));
      return container;
    }

    if (result.degraded) {
      const warn = this.el('div', '');
      warn.style.cssText = 'font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#f59e0b;margin-bottom:6px;padding:3px 6px;background:#1c1400;border-radius:3px';
      warn.textContent = result.gasSensitivity && !result.jodiOilCoverage
        ? result.gasSensitivity.modelBasis === ASSUMED_ROUTE_BASIS
          ? 'Shipping flow data unavailable. Gas sensitivity uses an assumed route baseline.'
          : 'Shipping flow data unavailable. The gas result does not use it.'
        : 'Live flow data unavailable — using historical baseline';
      container.append(warn);
    }

    const baselines = this.renderCrudeShareBaselines(result);
    if (baselines) container.append(baselines);

    if (result.products.length > 0) {
      // Live flow ratio is a chokepoint-level figure, not a per-product one. Surface it once
      // as a note instead of repeating the same value across every row (see #2971).
      if (result.portwatchCoverage && result.liveFlowRatio != null) {
        const note = this.el('div', '');
        note.style.cssText = 'font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#aaa;margin-bottom:4px';
        note.textContent = `Current transit flow vs baseline: ${Math.round(result.liveFlowRatio * 100)}%`;
        container.append(note);
      }

      const table = this.el('table', '');
      table.style.cssText = 'width:100%;font-size:calc(11px * var(--wm-panel-effective-scale, 1));border-collapse:collapse;margin-bottom:6px';
      const thead = this.el('thead', '');
      const hr = this.el('tr', '');
      const headers = ['Product', 'Demand', 'Refinery loss', 'Deficit'];
      for (const h of headers) {
        const th = this.el('th', '');
        th.textContent = h;
        th.style.cssText = 'text-align:left;color:#aaa;padding:2px 4px';
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);

      const tbody = this.el('tbody', '');
      for (const p of result.products as ProductImpact[]) {
        const tr = this.el('tr', '');
        const defColor = p.deficitPct > 30 ? '#ef4444' : p.deficitPct > 10 ? '#f59e0b' : '#22c55e';
        const cells = [
          p.product,
          `${p.demandKbd} kbd`,
          `${p.outputLossKbd} kbd`,
          `${p.deficitPct.toFixed(1)}%`,
        ];
        cells.forEach((val, i) => {
          const td = this.el('td', '');
          td.textContent = val;
          td.style.cssText = `padding:2px 4px${i === 3 ? `;color:${defColor}` : ''}`;
          tr.append(td);
        });
        tbody.append(tr);
      }
      table.append(tbody);
      container.append(table);

      // The deficit is net of product trade, so it is not loss ÷ demand. The
      // handler names the trade basis in its "product balance, <basis>:" line.
      const balance = (result.limitations ?? []).find((l) => l.startsWith('product balance, ') && !l.startsWith('product balance, current flows'));
      if (balance) {
        const basis = balance.slice('product balance, '.length, balance.indexOf(':')).replace(/ \((.*)\)$/, ' $1');
        const tradeNote = this.el('div', '');
        tradeNote.style.cssText = 'font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#aaa;margin-bottom:4px';
        const importsModeled = !(result.limitations ?? []).some((l) => l.startsWith('Gulf-origin product imports are not modeled'));
        tradeNote.textContent = `Deficit nets exports redirected home${importsModeled ? ' and adds lost Gulf-origin imports' : ''} (${basis}); see Model assumptions.`;
        container.append(tradeNote);
      }
    }

    // -1 marks a net exporter, from IEA or from JODI production and trade, and
    // holds even when the import inputs are missing (exporters file few).
    if (result.effectiveCoverDays < 0) {
      const coverRow = this.el('div', 'cdp-economic-source', 'Net oil exporter — strategic reserve cover not applicable');
      coverRow.style.cssText += ';margin-bottom:4px';
      container.append(coverRow);
    } else if (result.ieaStocksCoverage) {
      const coverRow = this.el('div', 'cdp-economic-source');
      coverRow.style.cssText += ';margin-bottom:4px';
      // effectiveCoverDays is 0 whenever the oil loss was not modeled (missing
      // JODI crude imports or Comtrade origin share); the handler says so in a
      // limitation. That zero is "not computed", never "reserves exhausted".
      const oilNotModeled = !result.jodiOilCoverage || !result.comtradeCoverage
        || (result.limitations ?? []).some((l) => l.includes('effective cover are not modeled'));
      let coverText: string;
      if (oilNotModeled) {
        coverText = 'IEA cover: not modeled for this scenario (crude import inputs unavailable)';
      } else if (result.effectiveCoverDays > 0) {
        coverText = `IEA cover: ~${result.effectiveCoverDays} days under this scenario`;
      } else {
        coverText = 'IEA cover: 0 days (reserves exhausted under this scenario)';
      }
      coverRow.textContent = coverText;
      container.append(coverRow);
    } else {
      const reserve = this.renderReportedStocks(result);
      if (reserve) container.append(reserve);
    }

    const assessmentEl = this.el('div', '');
    assessmentEl.style.cssText = 'font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#d1d5db;line-height:1.4;margin-top:4px';
    assessmentEl.textContent = result.assessment;
    container.append(assessmentEl);

    if (result.limitations && result.limitations.length > 0) {
      const details = this.el('details', '') as HTMLDetailsElement;
      details.style.cssText = 'margin-top:6px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#9ca3af';
      const summary = this.el('summary', '');
      summary.style.cssText = 'cursor:pointer;color:#6b7280';
      summary.textContent = 'Model assumptions';
      details.append(summary);
      const ul = this.el('ul', '');
      ul.style.cssText = 'margin:4px 0 0 12px;padding:0;list-style:disc';
      for (const lim of result.limitations) {
        const li = this.el('li', '');
        li.textContent = lim;
        ul.append(li);
      }
      details.append(ul);
      container.append(details);
    }

    if (result.gasSensitivity?.dataAvailable) {
      const gi = result.gasSensitivity;
      // Only the fixed route fraction is an assumption; measured shares and a
      // recorded zero are labelled as what they are.
      const measuredLng = gi.modelBasis === MEASURED_LNG_BASIS;
      const assumedRoute = gi.modelBasis === ASSUMED_ROUTE_BASIS;
      const gasSection = this.el('div', '');
      gasSection.style.cssText = 'margin-top:10px;border-top:1px solid #374151;padding-top:8px';

      const gasTitle = this.el('div', '');
      gasTitle.style.cssText = 'font-size:calc(11px * var(--wm-panel-effective-scale, 1));font-weight:600;color:#e5e7eb;margin-bottom:4px';
      gasTitle.textContent = assumedRoute ? 'Gas / liquefied natural gas assumed sensitivity' : 'Gas / liquefied natural gas Hormuz exposure';
      gasSection.append(gasTitle);

      const metrics = this.el('div', 'cdp-economic-source');
      const lngShare = gi.lngShareOfImports == null ? 'unknown' : `${(gi.lngShareOfImports * 100).toFixed(0)}%`;
      const loss = gi.lngDisruptionTj > 0 && gi.lngDisruptionTj < 0.1 ? '<0.1' : gi.lngDisruptionTj.toFixed(1);
      const demandPct = gi.deficitPct > 0 && gi.deficitPct < 0.1 ? '<0.1' : gi.deficitPct.toFixed(1);
      const lossLabel = measuredLng
        ? `Monthly loss at the ${gi.preCrisisBaseline ? 'pre-crisis' : 'current-flows'} share`
        : assumedRoute ? 'Assumed monthly loss' : 'Monthly loss';
      metrics.textContent = `Recorded liquefied natural gas share: ${lngShare} | ${lossLabel}: ${loss} terajoules | Share of recorded demand: ${demandPct}%`;
      gasSection.append(metrics);

      if (measuredLng && (gi.preCrisisBaseline || gi.currentFlows)) {
        // Both measured baselines, each labelled with the months it covers.
        const pre = gi.preCrisisBaseline;
        const now = gi.currentFlows;
        const terajoules = (v: number) => (v > 0 && v < 0.1 ? '<0.1' : v.toFixed(1));
        const shares = this.el('div', 'cdp-economic-source');
        shares.style.cssText += ';margin-top:4px';
        shares.textContent = 'Hormuz share of LNG imports (Qatar and the UAE, UN Comtrade): '
          + (pre ? `pre-crisis ${lngSharePct(pre.hormuzLngShare)}% (${lngWindowLabel(pre)})` : 'pre-crisis unavailable')
          + ' | '
          + (now
            ? `current flows ${lngSharePct(now.hormuzLngShare)}% (${lngWindowLabel(now)})${pre ? `, monthly loss ${terajoules(now.lngDisruptionTj)} terajoules` : ''}`
            : 'current flows unavailable');
        gasSection.append(shares);
      }

      if (gi.storage) {
        const s = gi.storage;
        const storageDiv = this.el('div', 'cdp-economic-source');
        storageDiv.style.cssText += ';margin-top:4px';
        storageDiv.textContent = `GIE gas storage: ${s.fillPct.toFixed(1)}% full (${s.gasTwh.toFixed(1)} TWh), observed ${s.date || 'date unknown'}. Operational endurance is not estimated.`;
        gasSection.append(storageDiv);
      }

      const srcBadge = this.el('div', '');
      srcBadge.style.cssText = 'font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#9ca3af;margin-top:2px';
      srcBadge.textContent = measuredLng
        ? `Gas inputs: JODI, observation month ${gi.dataMonth || 'unknown'}; LNG origin: UN Comtrade. Availability does not establish freshness.`
        : `Gas inputs: JODI, observation month ${gi.dataMonth || 'unknown'}. Availability does not establish freshness.`;
      gasSection.append(srcBadge);

      const gasAssess = this.el('div', '');
      gasAssess.style.cssText = 'font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#d1d5db;line-height:1.4;margin-top:4px';
      gasAssess.textContent = gi.assessment;
      gasSection.append(gasAssess);

      container.append(gasSection);
    }

    return container;
  }

  public updateMaritimeActivity(data: CountryPortActivityData): void {
    if (!this.maritimeBody) return;

    if (!data.available || data.ports.length === 0) {
      this.maritimeBody.replaceChildren(this.makeEmpty('No maritime activity data available for this country.'));
      return;
    }

    this.maritimeBody.replaceChildren();

    if (data.stale) {
      this.maritimeBody.append(this.el('p', 'cdp-measure-note cdp-maritime-stale',
        'Out of date: IMF PortWatch has not updated this country for over a week. These are the latest figures available.'));
    }

    const table = this.el('table', 'cdp-maritime-table');
    const thead = this.el('thead');
    const headerRow = this.el('tr');
    for (const col of ['Port', 'Tanker Calls (30d)', 'Trend', 'Import cargo (tonnes)', 'Export cargo (tonnes)']) {
      const th = this.el('th', '', col);
      headerRow.append(th);
    }
    thead.append(headerRow);
    table.append(thead);

    const tbody = this.el('tbody');
    for (const port of data.ports) {
      const tr = this.el('tr');

      const nameCell = this.el('td', 'cdp-maritime-port');
      nameCell.textContent = port.portName;
      tr.append(nameCell);

      const callsCell = this.el('td', '', String(port.tankerCalls30d));
      tr.append(callsCell);

      const trendCell = this.el('td', 'cdp-maritime-trend');
      const pct = port.trendDeltaPct;
      if (pct !== 0 || port.tankerCalls30d > 0) {
        const sign = pct > 0 ? '+' : '';
        trendCell.textContent = `${sign}${pct.toFixed(1)}%`;
        if (pct > 0) trendCell.classList.add('cdp-trend-up');
        else if (pct < 0) trendCell.classList.add('cdp-trend-down');
      } else {
        trendCell.textContent = 'n/a';
      }
      tr.append(trendCell);

      const fmtTonnes = (v: number): string =>
        v >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : v >= 1_000 ? `${(v / 1_000).toFixed(0)}K` : String(Math.round(v));

      const importTonnes = port.importTankerTonnes ?? port.importTankerDwt;
      const exportTonnes = port.exportTankerTonnes ?? port.exportTankerDwt;
      tr.append(this.el('td', '', fmtTonnes(importTonnes)));
      tr.append(this.el('td', '', fmtTonnes(exportTonnes)));

      tbody.append(tr);
    }
    table.append(tbody);
    const scrollWrap = this.el('div', 'cdp-maritime-scroll');
    scrollWrap.append(table);
    this.maritimeBody.append(scrollWrap);

    const formatIsoDateShort = (iso: string): string => {
      const datePart = iso.split('T')[0] ?? iso;
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
      if (!match) return datePart;
      const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
      if (Number.isNaN(parsed.getTime())) return datePart;
      return parsed.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    };
    const footerParts = ['Source: IMF PortWatch'];
    if (data.dataAsOf) {
      footerParts.push(`30 days to ${formatIsoDateShort(data.dataAsOf)}`);
    }
    if (data.fetchedAt) {
      footerParts.push(`fetched ${formatIsoDateShort(data.fetchedAt)}`);
    }
    this.maritimeBody.append(this.el('div', 'cdp-section-source', footerParts.join(' \u00B7 ')));
  }

  public updateTradeExposure(data: GetCountryChokepointIndexResponse | null, sectors?: SectorExposureSummary[]): void {
    if (!this.tradeExposureBody) return;

    if (data == null || data.exposures.length === 0) {
      this.cachedTradeExposureData = null;
      this.cachedSectors = [];
      this.tradeExposureBody.replaceChildren(this.makeEmpty('No trade exposure data available for this country.'));
      this.updateMultiSectorCostShock(null);
      return;
    }

    this.cachedTradeExposureData = data;
    this.cachedSectors = sectors ?? [];

    this.renderTradeExposureContent();
    if (this.canRequestPremium()) {
      if (data.primaryChokepointId) void this.loadCostShock(data.primaryChokepointId);
      else this.updateMultiSectorCostShock(null);
    }
  }

  private renderTradeExposureContent(): void {
    if (!this.tradeExposureBody || !this.cachedTradeExposureData) return;
    const data = this.cachedTradeExposureData;
    const sectors = this.cachedSectors;

    this.tradeExposureBody.replaceChildren();

    const vulnScore = Math.round(data.vulnerabilityIndex);
    const vulnDiv = this.el('div', 'cdp-vuln-index', `Vulnerability: ${vulnScore}/100`);
    vulnDiv.style.color = CountryDeepDivePanel.exposureScoreColor(vulnScore);
    this.tradeExposureBody.append(vulnDiv);

    if (sectors && sectors.length > 0) {
      const sectorLabel = this.el('div', 'cdp-section-sublabel', 'Sector exposure by primary chokepoint');
      this.tradeExposureBody.append(sectorLabel);

      const table = this.el('table', 'cdp-trade-exposure-table');
      const thead = this.el('thead');
      const headerRow = this.el('tr');
      headerRow.append(this.el('th', '', 'Sector'));
      headerRow.append(this.el('th', '', 'Chokepoint'));
      headerRow.append(this.el('th', 'cdp-exposure-score-header', 'Risk'));
      thead.append(headerRow);
      table.append(thead);

      const tbody = this.el('tbody');
      for (const s of sectors.slice(0, 10)) {
        const isSelected = this.selectedSectorHs2 === s.hs2;
        const detailId = `cdp-sector-detail-${s.hs2}`;
        const tr = this.el('tr');
        tr.className = `cdp-sector-row${isSelected ? ' cdp-sector-row--selected' : ''}`;
        tr.dataset.hs2 = s.hs2;
        const sectorCell = this.el('td', 'cdp-sector-label');
        const toggle = this.el('button', 'cdp-sector-toggle', s.label);
        toggle.type = 'button';
        toggle.dataset.hs2 = s.hs2;
        toggle.setAttribute('aria-expanded', String(isSelected));
        toggle.setAttribute('aria-controls', detailId);
        const flag = DEPENDENCY_FLAG_LABELS[s.dependencyFlag];
        if (flag) {
          const badge = this.el('span', `cdp-dep-badge ${flag.cls}`, flag.text);
          toggle.append(badge);
        }
        sectorCell.append(toggle);
        const cpCell = this.el('td', 'cdp-chokepoint-name');
        cpCell.textContent = s.primaryChokepointName;
        const scoreCell = this.el('td', 'cdp-exposure-score');
        scoreCell.textContent = `${s.exposureScore.toFixed(0)}`;
        scoreCell.style.color = CountryDeepDivePanel.exposureScoreColor(s.exposureScore);
        tr.append(sectorCell, cpCell, scoreCell);
        tbody.append(tr);

        if (isSelected) {
          const detailRow = this.el('tr');
          detailRow.className = 'cdp-sector-detail-row';
          detailRow.id = detailId;
          const detailCell = this.el('td');
          detailCell.setAttribute('colspan', '3');
          detailCell.append(this.buildRouteDetail(s));
          detailRow.append(detailCell);
          tbody.append(detailRow);
        }
      }
      table.append(tbody);

      tbody.addEventListener('click', (e) => {
        const target = getEventElement(e.target);
        if (!target) return;
        const row = target.closest<HTMLElement>('tr.cdp-sector-row');
        if (!row?.dataset.hs2) return;
        const focusedToggle = target.closest<HTMLButtonElement>('button.cdp-sector-toggle');
        const shouldRestoreFocus = focusedToggle === document.activeElement;
        const hs2 = row.dataset.hs2;
        this.handleSectorRowClick(hs2);
        if (shouldRestoreFocus) {
          this.tradeExposureBody
            ?.querySelector<HTMLButtonElement>(`button.cdp-sector-toggle[data-hs2="${hs2}"]`)
            ?.focus({ preventScroll: true });
        }
      });

      this.tradeExposureBody.append(table);
    } else {
      const sorted = [...data.exposures].sort((a, b) => b.exposureScore - a.exposureScore).slice(0, 3);
      const table = this.el('table', 'cdp-trade-exposure-table');
      const tbody = this.el('tbody');
      for (const entry of sorted) {
        const tr = this.el('tr');
        const nameCell = this.el('td', 'cdp-chokepoint-name');
        nameCell.textContent = entry.chokepointName || entry.chokepointId.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
        const barWrap = this.el('td', 'cdp-exposure-bar-wrap');
        const bar = this.el('div', 'cdp-exposure-bar');
        bar.style.width = `${Math.min(entry.exposureScore, 100)}%`;
        barWrap.append(bar);
        const pctCell = this.el('td', 'cdp-exposure-pct', `${entry.exposureScore.toFixed(1)}`);
        pctCell.style.color = CountryDeepDivePanel.exposureScoreColor(entry.exposureScore);
        tr.append(nameCell, barWrap, pctCell);
        tbody.append(tr);
      }
      table.append(tbody);
      this.tradeExposureBody.append(table);
    }

    const footer = this.el('div', 'cdp-card-footer', 'Source: Comtrade \u00B7 HS2 sectors \u00B7 Scores indicate route overlap, not share');
    this.tradeExposureBody.append(footer);
  }

  private handleSectorRowClick(hs2: string): void {
    this.sectorBypassAbort?.abort();
    this.sectorBypassAbort = null;
    this.map?.clearHighlightedRoute();

    if (this.selectedSectorHs2 === hs2) {
      this.selectedSectorHs2 = null;
      this.renderTradeExposureContent();
      return;
    }

    if (this.isMaximizedState) this.minimize();

    this.selectedSectorHs2 = hs2;
    this.renderTradeExposureContent();

    this.costShockCalcBody?.closest('.cdp-section-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    const sector = this.cachedSectors.find(s => s.hs2 === hs2);
    if (!sector) return;

    const matchingRoutes = getChokepointRoutes(sector.primaryChokepointId);
    const matchingRouteIds = matchingRoutes.map(r => r.id);

    if (matchingRouteIds.length > 0) {
      this.map?.highlightRoute(matchingRouteIds);
      this.map?.zoomToRoutes(matchingRouteIds);
    }
  }

  private buildRouteDetail(sector: SectorExposureSummary): HTMLElement {
    const wrap = this.el('div', 'cdp-route-detail');

    const matchingRoutes = getChokepointRoutes(sector.primaryChokepointId);

    if (matchingRoutes.length === 0) {
      wrap.append(this.el('div', 'cdp-route-path', 'No maritime route data'));
      return wrap;
    }

    const portMap = new Map(PORTS.map(p => [p.id, p.name]));
    const waterwayMap = new Map(STRATEGIC_WATERWAYS.map(w => [w.id, w.name]));

    const cpName = waterwayMap.get(sector.primaryChokepointId) ?? sector.primaryChokepointName;
    const routesLabel = this.el('div', 'cdp-bypass-heading', `Routes via ${cpName}:`);
    wrap.append(routesLabel);

    for (const route of matchingRoutes) {
      const pathParts: string[] = [];
      pathParts.push(portMap.get(route.from) ?? route.from);
      for (const wp of route.waypoints) {
        pathParts.push(waterwayMap.get(wp) ?? wp);
      }
      pathParts.push(portMap.get(route.to) ?? route.to);
      const pathStr = pathParts.map(p => escapeHtml(p)).join(' \u2192 ');

      const pathEl = this.el('div', 'cdp-route-path');
      setTrustedHtml(pathEl, trustedHtml(`${escapeHtml(route.name)}: ${pathStr}`, "legacy direct innerHTML migration"));
      wrap.append(pathEl);
    }

    const statsEl = this.el('div', 'cdp-route-stats');
    const distEl = this.el('div');
    setTrustedHtml(distEl, trustedHtml(`Distance: <span>\u2014</span>`, "legacy direct innerHTML migration"));
    const transitEl = this.el('div');
    setTrustedHtml(transitEl, trustedHtml(`Transit: <span>\u2014</span>`, "legacy direct innerHTML migration"));
    const riskEl = this.el('div');
    const riskScore = sector.exposureScore;
    const riskColor = riskScore >= 70 ? '#ef4444' : riskScore > 30 ? '#f59e0b' : '#94a3b8';
    setTrustedHtml(riskEl, trustedHtml(`Chokepoint Risk: <span style="color:${riskColor}">${riskScore.toFixed(0)}/100</span>`, "legacy direct innerHTML migration"));
    const routeCountEl = this.el('div');
    setTrustedHtml(routeCountEl, trustedHtml(`Routes via chokepoint: <span>${matchingRoutes.length}</span>`, "legacy direct innerHTML migration"));
    statsEl.append(distEl, transitEl, riskEl, routeCountEl);
    wrap.append(statsEl);

    const bypassSection = this.el('div', 'cdp-bypass-section');
    const bypassHeading = this.el('div', 'cdp-bypass-heading', 'Bypass Options');
    bypassSection.append(bypassHeading);
    const bypassContent = this.el('div');

    const isPro = this.canRequestPremium();
    if (!isPro) {
      const gateEl = this.makeProLocked('Bypass corridors available with PRO');
      gateEl.addEventListener('click', () => trackGateHit('sector-bypass-corridors'), { once: true });
      bypassContent.append(gateEl);
    } else {
      bypassContent.append(this.makeLoading('Loading bypass options\u2026'));
      this.sectorBypassAbort = new AbortController();
      const signal = this.sectorBypassAbort.signal;
      void (this.source ? this.source.bypass(sector.primaryChokepointId, combineAbortSignals([signal, this.signal])) : fetchBypassOptions(sector.primaryChokepointId, 'container', 100)).then(resp => {
        if (signal.aborted) return;
        bypassContent.replaceChildren();
        const top3 = resp.options.slice(0, 3);
        if (top3.length === 0) {
          bypassContent.append(this.el('div', 'cdp-route-path', 'No bypass options available'));
          return;
        }
        const tbl = this.el('table', 'cdp-trade-exposure-table');
        const tHead = this.el('thead');
        const hRow = this.el('tr');
        hRow.append(this.el('th', '', 'Corridor'), this.el('th', '', '+Days'), this.el('th', '', '+Cost'), this.el('th', '', 'Risk'));
        tHead.append(hRow);
        tbl.append(tHead);
        const tBody = this.el('tbody');
        const riskTierMap: Record<string, string> = {
          WAR_RISK_TIER_UNSPECIFIED: 'Unknown',
          WAR_RISK_TIER_WAR_ZONE: 'War Zone',
          WAR_RISK_TIER_CRITICAL: 'Critical',
          WAR_RISK_TIER_HIGH: 'High',
          WAR_RISK_TIER_ELEVATED: 'Elevated',
          WAR_RISK_TIER_NORMAL: 'Normal',
        };
        for (const opt of top3) {
          const r = this.el('tr');
          r.append(
            this.el('td', '', opt.name),
            this.el('td', '', opt.addedTransitDays > 0 ? `+${opt.addedTransitDays}d` : '\u2014'),
            this.el('td', '', opt.addedCostMultiplier > 1 ? `+${((opt.addedCostMultiplier - 1) * 100).toFixed(0)}%` : '\u2014'),
            this.el('td', '', riskTierMap[opt.bypassWarRiskTier] ?? opt.bypassWarRiskTier),
          );
          tBody.append(r);
        }
        tbl.append(tBody);
        bypassContent.append(tbl);
      }).catch(() => {
        if (signal.aborted) return;
        bypassContent.replaceChildren();
        bypassContent.append(this.el('div', 'cdp-route-path', 'Bypass data unavailable'));
      });
    }

    bypassSection.append(bypassContent);
    wrap.append(bypassSection);
    return wrap;
  }

  public updateProductImports(data: CountryProductsResponse | null): void {
    if (!this.productImportsBody) return;
    this.productImportsBody.replaceChildren();
    if (!data) {
      this.productImportsBody.append(this.makeEmpty('No data available'));
      return;
    }
    // Mirror rows are partner-declared exports, never the reporter's observed
    // imports, so the basis is labelled before any row is read (#11663).
    if (data.evidence?.state === 'partner_mirror') {
      const mirror = this.el('div', 'cdp-card-footer');
      const label = this.badge(PARTNER_MIRROR_LABEL, 'cdp-state-badge partner-mirror');
      label.title = PARTNER_MIRROR_NOTE;
      mirror.append(label, document.createTextNode(` ${PARTNER_MIRROR_NOTE}`));
      this.productImportsBody.append(mirror);
    }
    this.productImportsBody.append(this.el('div', 'cdp-card-footer', `Cache state: ${data.evidence?.state?.trim() || 'unavailable'} · Cache source: ${data.evidence?.source?.trim() || 'unavailable'}`));
    if (data.products.length === 0) {
      this.productImportsBody.append(this.makeEmpty('No data available'));
      return;
    }
    this.renderProductSelector(data.products);
  }

  public updateCommodityVulnerabilities(data: GetCountryVulnerabilitiesResponse | null): void {
    if (!this.commodityVulnerabilityBody) return;
    this.commodityVulnerabilityBody.replaceChildren();
    if (!data || data.upstreamUnavailable) {
      this.commodityVulnerabilityBody.append(this.makeEmpty(t('components.supplyVulnerability.unavailable')));
      return;
    }
    if (data.vulnerabilities.length === 0) {
      this.commodityVulnerabilityBody.append(this.makeEmpty(t('components.supplyVulnerability.noCoverage')));
      return;
    }

    const list = this.el('div', 'cdp-vulnerability-list');
    for (const vulnerability of data.vulnerabilities.slice(0, 10)) {
      list.append(this.renderCommodityVulnerability(vulnerability));
    }
    this.commodityVulnerabilityBody.append(list);
    const footer = this.el('div', 'cdp-card-footer');
    footer.append(document.createTextNode(`${t('components.supplyVulnerability.methodology')}: `));
    const link = this.el('a', 'cdp-vulnerability-methodology', data.methodologyVersion);
    link.href = '/docs/methodology/supply-vulnerability';
    link.target = '_blank';
    link.rel = 'noopener';
    footer.append(link);
    this.commodityVulnerabilityBody.append(footer);
  }

  private renderCommodityVulnerability(vulnerability: CommodityVulnerability): HTMLElement {
    const row = this.el('details', `cdp-vulnerability-row cdp-vulnerability-${vulnerability.band || 'unknown'}`);
    const summary = this.el('summary', 'cdp-vulnerability-summary');
    const identity = this.el('span', 'cdp-vulnerability-commodity', vulnerability.commodity);
    const score = vulnerability.score == null
      ? t('components.supplyVulnerability.unknown')
      : vulnerability.score.toFixed(1);
    const badge = this.el('span', 'cdp-vulnerability-score', score);
    badge.dataset.state = vulnerability.state;
    badge.title = vulnerability.reasons.join(', ');
    const stateLabel = vulnerability.state === 'ok'
      ? t('components.supplyVulnerability.stateOk')
      : vulnerability.state === 'stale_input'
        ? t('components.supplyVulnerability.stateStale')
        : t('components.supplyVulnerability.stateInsufficient');
    const state = this.el('span', 'cdp-vulnerability-state', stateLabel);
    state.dataset.state = vulnerability.state;
    summary.append(identity, state, badge);
    row.append(summary);

    const components = this.el('div', 'cdp-vulnerability-components');
    components.append(
      this.vulnerabilityComponent(
        t('components.supplyVulnerability.concentration'),
        vulnerability.components?.sourceConcentration?.value,
        vulnerability.components?.sourceConcentration?.coverage || '',
      ),
      this.vulnerabilityComponent(
        t('components.supplyVulnerability.transit'),
        vulnerability.components?.transitExposure?.value,
        vulnerability.components?.transitExposure?.chokepoints
          .map((entry) => entry.name)
          .slice(0, 2)
          .join(', ') || '',
      ),
      this.vulnerabilityComponent(
        t('components.supplyVulnerability.buffer'),
        vulnerability.components?.buffer?.vulnerability,
        vulnerability.components?.buffer?.state || '',
      ),
    );
    row.append(components);

    const reasons = [...vulnerability.coverage, ...vulnerability.reasons];
    if (reasons.length > 0) {
      row.append(this.el('div', 'cdp-vulnerability-reasons', reasons.join(' · ')));
    }

    const sources = this.collectVulnerabilitySources(vulnerability);
    if (sources.length > 0) {
      const sourceList = this.el('div', 'cdp-vulnerability-sources');
      sourceList.append(this.el('span', 'cdp-vulnerability-source-label', `${t('components.supplyVulnerability.sources')}: `));
      for (const [index, source] of sources.entries()) {
        const link = this.el('a', 'cdp-vulnerability-source', source.sourceName || source.sourceKey);
        link.href = validateUrl(source.sourceUrl);
        link.target = '_blank';
        link.rel = 'noopener';
        sourceList.append(link);
        if (index < sources.length - 1) sourceList.append(document.createTextNode(' · '));
      }
      row.append(sourceList);
    }
    return row;
  }

  private vulnerabilityComponent(label: string, value: number | undefined, detail: string): HTMLElement {
    const item = this.el('div', 'cdp-vulnerability-component');
    item.append(
      this.el('span', 'cdp-vulnerability-component-label', label),
      this.el(
        'strong',
        'cdp-vulnerability-component-value',
        value == null ? t('components.supplyVulnerability.unknown') : `${Math.round(value * 100)}%`,
      ),
    );
    if (detail) item.append(this.el('span', 'cdp-vulnerability-component-detail', detail.replace(/_/g, ' ')));
    return item;
  }

  private collectVulnerabilitySources(vulnerability: CommodityVulnerability): VulnerabilityInput[] {
    const inputs = [
      ...(vulnerability.components?.sourceConcentration?.inputs || []),
      ...(vulnerability.components?.transitExposure?.chokepoints.flatMap((entry) => entry.inputs) || []),
      ...(vulnerability.components?.buffer?.inputs || []),
    ];
    const unique = new Map<string, VulnerabilityInput>();
    for (const input of inputs) {
      if (input.sourceUrl && !unique.has(input.sourceUrl)) unique.set(input.sourceUrl, input);
    }
    return [...unique.values()].slice(0, 4);
  }

  private renderProductSelector(products: CountryProduct[]): void {
    if (!this.productImportsBody) return;
    const wrap = this.el('div', 'cdp-product-selector');
    const input = this.el('input', 'cdp-product-search');
    input.type = 'text';
    input.placeholder = 'Search products...';
    input.setAttribute('autocomplete', 'off');

    const list = this.el('div', 'cdp-product-list');
    const detailMount = this.el('div', 'cdp-product-detail');

    const renderList = (filter: string) => {
      list.replaceChildren();
      const lower = filter.toLowerCase();
      const filtered = lower
        ? products.filter(p => p.description.toLowerCase().includes(lower) || p.hs4.includes(lower))
        : products;
      for (const p of filtered.slice(0, 12)) {
        const item = this.el('button', 'cdp-product-item');
        item.type = 'button';
        item.textContent = `${p.description} (HS ${p.hs4})`;
        item.addEventListener('click', () => {
          input.value = p.description;
          list.replaceChildren();
          this.renderProductDetail(detailMount, p);
        });
        list.append(item);
      }
    };

    input.addEventListener('input', () => renderList(input.value));
    input.addEventListener('focus', () => {
      if (list.children.length === 0) renderList(input.value);
    });

    this.productImportsBody.addEventListener('click', (e) => {
      if (!(e.target instanceof HTMLElement) || closestEventTarget(e.target, '.cdp-product-selector')) return;
      list.replaceChildren();
    });

    wrap.append(input, list);
    this.productImportsBody.append(wrap, detailMount);

    const first = products[0];
    if (first) {
      input.value = first.description;
      this.renderProductDetail(detailMount, first);
    }
  }

  private renderProductDetail(mount: HTMLElement, product: CountryProduct): void {
    mount.replaceChildren();

    const header = this.el('div', 'cdp-product-header');
    header.append(
      this.el('span', 'cdp-product-name', `${product.description} (HS ${product.hs4})`),
      this.el('span', 'cdp-product-value', this.formatMoney(product.totalValue)),
    );
    mount.append(header);

    const year = Number.isInteger(product.year) && product.year > 0 ? product.year : 'unavailable';
    mount.append(this.el('div', 'cdp-card-footer', `Source: UN Comtrade HS4 bilateral · ${year}`));
    const selection = product.partnerBasis === 'leading_5' ? 'Leading five' : product.partnerBasis === 'share_threshold' ? 'Suppliers selected by share' : 'Supplier selection unavailable';
    const count = product.partnerBasis !== 'leading_5' && typeof product.omittedPartnerCount === 'number' && Number.isInteger(product.omittedPartnerCount) && product.omittedPartnerCount >= 0 ? product.omittedPartnerCount : 'unavailable';
    const share = product.partnerBasis !== 'leading_5' && typeof product.omittedPartnerShare === 'number' && Number.isFinite(product.omittedPartnerShare) && product.omittedPartnerShare >= 0 && product.omittedPartnerShare <= 1 ? `${product.omittedPartnerShare * 100}%` : 'unavailable';
    mount.append(this.el('div', 'cdp-card-footer', `${selection} · Omitted suppliers: ${count} · Omitted share: ${share}`));

    if (product.topExporters.length === 0) {
      mount.append(this.makeEmpty('No exporter data'));
      return;
    }

    const table = this.el('table', 'cdp-product-suppliers-table');
    const thead = this.el('thead');
    const hr = this.el('tr');
    hr.append(this.el('th', '', 'Supplier'));
    hr.append(this.el('th', '', 'Share'));
    hr.append(this.el('th', '', 'Value'));
    hr.append(this.el('th', '', 'Route Risk'));
    thead.append(hr);
    table.append(thead);

    const tbody = this.el('tbody');
    const recsMount = this.el('div', 'cdp-recommendations');

    type ExporterRow = { partnerIso2: string; share: number; value: number; risk: EnrichedExporter['risk'] | null };

    const renderRows = (enriched: EnrichedExporter[] | null) => {
      tbody.replaceChildren();
      recsMount.replaceChildren();

      const importerCode = this.currentCode;
      const rawRows: ExporterRow[] = enriched ?? product.topExporters.map(exp => ({
        partnerIso2: exp.partnerIso2,
        share: exp.share,
        value: exp.value,
        risk: null,
      }));
      // Drop self-imports (receiver = supplier) and rows with unresolved partner ISO2 codes;
      // the seeder emits partnerIso2='' when a UN code can't be mapped, which surfaced as "N/A" rows.
      const isVisible = (iso2: string) => Boolean(iso2) && iso2 !== importerCode;
      const rows = rawRows.filter(r => isVisible(r.partnerIso2));
      const visibleEnriched = enriched ? enriched.filter(e => isVisible(e.partnerIso2)) : null;

      if (rows.length === 0) {
        const empty = this.el('div', 'cdp-recommendation-item');
        empty.textContent = '\u2139 No external suppliers in available trade data.';
        recsMount.append(empty);
        return;
      }

      for (const exp of rows) {
        const tr = this.el('tr');
        const supplierTd = this.el('td', 'cdp-product-supplier');
        const flag = exp.partnerIso2 ? CountryDeepDivePanel.toFlagEmoji(exp.partnerIso2) : '';
        supplierTd.textContent = `${flag} ${exp.partnerIso2}`;
        tr.append(supplierTd);

        const shareTd = this.el('td', 'cdp-product-share');
        const pct = Math.round(exp.share * 100);
        shareTd.textContent = `${pct}%`;
        const barWrap = this.el('div', 'cdp-product-share-bar-wrap');
        const bar = this.el('div', 'cdp-product-share-bar');
        bar.style.width = `${Math.min(pct, 100)}%`;
        if (pct >= 50) bar.classList.add('cdp-product-share-high');
        barWrap.append(bar);
        shareTd.append(barWrap);
        tr.append(shareTd);

        tr.append(this.el('td', 'cdp-product-val', this.formatMoneyAtScale(exp.value, product.totalValue)));

        const riskTd = this.el('td', 'cdp-product-risk');
        if (exp.risk) {
          const badgeCls = `cdp-risk-badge cdp-risk-${exp.risk.riskLevel.replace('_', '-')}`;
          const badgeLabels: Record<string, string> = { safe: 'Safe', at_risk: 'At Risk', critical: 'Critical', unknown: 'Unknown' };
          const badge = this.el('span', badgeCls, badgeLabels[exp.risk.riskLevel] ?? exp.risk.riskLevel);
          riskTd.append(badge);

          if (exp.risk.transitChokepoints.length > 0) {
            const cpNames = exp.risk.transitChokepoints
              .map(cp => cp.disruptionScore === null ? `${cp.chokepointName} (no data)` : cp.chokepointName)
              .join(', ');
            const cpInfo = this.el('div', 'cdp-risk-chokepoints');
            cpInfo.textContent = cpNames;
            riskTd.append(cpInfo);
          }
        } else {
          riskTd.textContent = '\u2014';
        }
        tr.append(riskTd);
        tbody.append(tr);
      }

      if (visibleEnriched) {
        const hasCritical = visibleEnriched.some(e => e.risk.riskLevel === 'critical');
        const hasAtRisk = visibleEnriched.some(e => e.risk.riskLevel === 'at_risk');
        const hasUnknown = visibleEnriched.some(e => e.risk.riskLevel === 'unknown');
        const hasSafe = visibleEnriched.some(e => e.risk.riskLevel === 'safe');
        // A missing chokepoint score is missing evidence, not a safe route (#7990).
        const noRouteCount = visibleEnriched.filter(e => e.risk.unknownReason === 'no_route').length;
        const unmeasuredCount = visibleEnriched.filter(e => e.risk.unknownReason === 'unmeasured').length;
        const unknownParts: string[] = [];
        if (noRouteCount) unknownParts.push(`${noRouteCount} supplier(s) have no modeled route data.`);
        if (unmeasuredCount) unknownParts.push(`${unmeasuredCount} supplier(s) lack current disruption data for their modeled chokepoints.`);
        if (hasCritical || hasAtRisk) {
          for (const exp of visibleEnriched) {
            if (exp.risk.riskLevel === 'safe' || exp.risk.riskLevel === 'unknown') continue;
            const recCls = exp.risk.riskLevel === 'critical' ? 'cdp-recommendation-critical' : 'cdp-recommendation-warn';
            const item = this.el('div', `cdp-recommendation-item ${recCls}`);
            const expPct = Math.round(exp.share * 100);
            let text = `\u26A0 ${product.description} imports from ${exp.partnerIso2} (${expPct}%) transit`;
            if (exp.risk.transitChokepoints.length === 0) continue;
            // Critical/at-risk always has a measured score; unmeasured points rank last.
            const worstCp = exp.risk.transitChokepoints.reduce((a, b) => (a.disruptionScore ?? -1) >= (b.disruptionScore ?? -1) ? a : b);
            text += ` ${worstCp.chokepointName} (disruption ${worstCp.disruptionScore}/100).`;
            if (exp.safeAlternative && isVisible(exp.safeAlternative)) {
              const alt = visibleEnriched.find(e => e.partnerIso2 === exp.safeAlternative);
              const altPct = alt ? Math.round(alt.share * 100) : 0;
              const altFlag = CountryDeepDivePanel.toFlagEmoji(exp.safeAlternative);
              text += ` ${altFlag} ${exp.safeAlternative} supplies ${altPct}% via routes avoiding this chokepoint.`;
            }
            item.textContent = text;
            recsMount.append(item);
          }
          if (unknownParts.length) {
            const item = this.el('div', 'cdp-recommendation-item');
            item.textContent = `\u2139 ${unknownParts.join(' ')} Their route risk cannot be assessed.`;
            recsMount.append(item);
          }
        } else if (hasUnknown && !hasSafe) {
          const item = this.el('div', 'cdp-recommendation-item');
          item.textContent = unmeasuredCount
            ? `\u2139 ${unknownParts.join(' ')} Risk cannot be assessed.`
            : '\u2139 No modeled maritime route data available for these suppliers. Risk cannot be assessed.';
          recsMount.append(item);
        } else if (hasUnknown && hasSafe) {
          const safeCount = visibleEnriched.filter(e => e.risk.riskLevel === 'safe').length;
          const item = this.el('div', 'cdp-recommendation-item');
          item.textContent = `\u2139 ${safeCount} supplier(s) verified safe. ${unknownParts.join(' ')}`;
          recsMount.append(item);
        } else {
          const safeItem = this.el('div', 'cdp-recommendation-item cdp-recommendation-safe');
          safeItem.textContent = '\u2713 All current suppliers use routes that avoid disrupted chokepoints.';
          recsMount.append(safeItem);
        }
      }
    };

    renderRows(null);
    table.append(tbody);
    mount.append(table, recsMount);

    const importerIso2 = this.currentCode;
    const capturedCode = this.getCode();
    if (importerIso2) {
      (this.source ? this.source.chokepoints(this.signal) : fetchChokepointStatus()).then(resp => {
        if (this.getCode() !== capturedCode) return;
        if (!resp.chokepoints.length) return;
        // Partial, degraded or stale snapshots keep their measured scores but cannot make a route safe.
        const { scores, current } = chokepointScoreEvidence(resp);
        const enriched = computeAlternativeSuppliers(product.topExporters, importerIso2, scores, current);
        renderRows(enriched);
      }).catch(() => {
        console.warn('[deep-dive] Chokepoint status unavailable for route risk enrichment');
      });
    }
  }

  private factItem(label: string, value: string): HTMLElement {
    const wrapper = this.el('div', 'cdp-fact-item');
    wrapper.append(this.el('div', 'cdp-fact-label', label));
    wrapper.append(this.el('div', '', value));
    return wrapper;
  }

  public isSignalRowsBrief(): boolean {
    // Closing the page clears currentBrief but not the flag.
    return this.currentBriefIsSignalRows && this.currentBrief !== null;
  }

  public updateScore(score: CountryScore | null, _signals: CountrySignalCounts | null): void {
    this.currentScore = score;
    if (_signals) {
      this.currentSignals = _signals;
      this.signalsBody?.querySelector('.cdp-signal-chips')?.replaceWith(this.buildSignalChipsElement(_signals));
      if (!this.currentSignalDetails) this.signalBreakdownBody?.replaceChildren(this.makeEmpty('Qualified country observations are loading.'));
    }
    if (!this.scoreCard) return;
    // Partial DOM update: score number, level color, trend, component bars only
    const top = this.scoreCard.firstElementChild as HTMLElement | null;
    while (this.scoreCard.childElementCount > 1) {
      this.scoreCard.lastElementChild?.remove();
    }
    if (top) {
      const updatedEl = top.querySelector('.cdp-updated');
      if (updatedEl) updatedEl.textContent = `Updated ${score?.lastUpdated ? this.shortDate(score.lastUpdated) : '—'}`;
    }
    if (score) {
      const band = ciiBandForLevel(score.level);
      const scoreRow = this.el('div', 'cdp-score-row');
      const value = this.el('div', `cdp-score-value cii-${band}`, `${score.score}/100`);
      const trend = this.el('div', `cdp-trend cii-${band}`, `${score.level} · ${this.trendArrow(score.trend)} ${score.trend}`);
      scoreRow.append(value, trend);
      this.scoreCard.append(scoreRow);
      this.scoreCard.append(this.renderComponentBars(score.components));
      this.scoreCard.append(this.el('p', 'cdp-measure-note', 'Higher means more instability.'));
    } else {
      this.scoreCard.append(this.makeEmpty(t('countryBrief.ciiUnavailable')));
    }
    this.scoreCard.append(this.imageryContext);
  }

  public updateImageryChange(context: ImageryChangeContext | null): void {
    const summary = imageryChangeSummary(context);
    if (!summary) {
      this.imageryContext.replaceChildren();
      return;
    }
    const link = this.el('a', '', 'Methodology');
    link.setAttribute('href', IMAGERY_CONTEXT_METHODOLOGY_HREF);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    const exclusion = this.el('p', 'cdp-imagery-exclusion', `${IMAGERY_CONTEXT_EXCLUSION} `);
    exclusion.append(link);
    this.imageryContext.replaceChildren(this.el('p', 'cdp-imagery-summary', summary), exclusion);
    if (this.scoreCard && !this.imageryContext.isConnected) this.scoreCard.append(this.imageryContext);
  }

  public updateStock(data: StockIndexData): void {
    if (!data.available) {
      this.renderEconomicIndicators();
      return;
    }

    const delta = Number.parseFloat(data.weekChangePercent);
    const trend: TrendDirection = Number.isFinite(delta)
      ? delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat'
      : 'flat';

    const base = this.economicIndicators.filter((item) => item.label !== 'Stock Index' && item.label !== 'Weekly Momentum');
    const weeklyValue = data.weekChangePercent.trim();
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(weeklyValue) && Number.isFinite(delta)) {
      const magnitude = weeklyValue.replace(/^[+-]/, '');
      const negative = weeklyValue.startsWith('-') && /[1-9]/.test(magnitude.split(/[eE]/)[0] ?? '');
      base.unshift({
        label: 'Weekly Momentum',
        value: `${negative ? '-' : '+'}${magnitude}%`,
        trend,
      });
    }
    base.unshift({
      label: 'Stock Index',
      value: `${data.indexName}: ${data.price} ${data.currency}`,
      trend,
      source: 'Market Service',
    });
    this.economicIndicators = base.slice(0, 6);
    this.renderEconomicIndicators();
  }

  public updateMarkets(markets: PredictionMarket[], metadata?: { fetchedAt?: number }): void {
    if (!this.marketsBody) return;
    this.marketsBody.replaceChildren();

    if (markets.length === 0) {
      this.marketsBody.append(this.makeEmpty(t('countryBrief.noMarkets')));
    }

    for (const market of markets.slice(0, 5)) {
      const item = this.el('div', 'cdp-market-item');
      const top = this.el('div', 'cdp-market-top');
      const title = this.el('div', 'cdp-market-title', market.title);
      top.append(title);

      const link = validateUrl((market.source === 'kalshi' ? market.displayUrl ?? market.url : market.url) || '');
      if (link) {
        const anchor = this.el('a', 'cdp-market-link', 'Open');
        anchor.setAttribute('href', link);
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener');
        top.append(anchor);
      }

      const prob = this.el('div', 'cdp-market-prob', `Probability: ${Math.round(market.yesPrice)}%`);
      const source = market.source === 'kalshi' ? 'Kalshi' : 'Polymarket';
      const meta = this.el('div', 'cdp-market-meta');
      const sourceBadge = this.el('span', 'prediction-source', source);
      sourceBadge.dataset.source = market.source === 'kalshi' ? 'kalshi' : 'polymarket';
      meta.append(sourceBadge, document.createTextNode(market.endDate ? ` Ends ${this.shortDate(market.endDate)}` : ' Active'));
      const identity = this.el('div', 'cdp-market-contract', `Contract: ${market.id || 'Unknown'}`);
      identity.style.overflowWrap = 'anywhere';
      meta.append(identity);
      item.append(top, prob, meta);

      const expanded = this.el('div', 'cdp-expanded-only');
      if (market.volume != null) {
        expanded.append(this.el('div', 'cdp-market-volume', `Volume: $${market.volume.toLocaleString(getLocale())}`));
      }
      const yesPercent = Math.round(market.yesPrice);
      const noPercent = 100 - yesPercent;
      const bar = this.el('div', 'cdp-market-bar');
      const barYes = this.el('div', 'cdp-market-bar-yes');
      barYes.style.width = `${yesPercent}%`;
      const barNo = this.el('div', 'cdp-market-bar-no');
      barNo.style.width = `${noPercent}%`;
      bar.append(barYes, barNo);
      expanded.append(bar);
      item.append(expanded);

      this.marketsBody.append(item);
    }
    const fetchedAt = metadata?.fetchedAt;
    const snapshot = typeof fetchedAt === 'number' && Number.isFinite(fetchedAt) && fetchedAt > 0 ? new Date(fetchedAt) : null;
    const snapshotText = snapshot && Number.isFinite(snapshot.getTime()) ? `Market data snapshot: ${snapshot.toISOString()}. This time applies to the list.` : 'Snapshot time unavailable.';
    this.marketsBody.append(this.el('div', 'cdp-section-source cdp-economic-source', `${snapshotText} Quote times are not supplied.`));
  }

  public updateBrief(data: CountryIntelData): void {
    if (!this.briefBody || data.code !== this.currentCode) return;
    const focusWasInside = this.panel.contains(document.activeElement);
    const accessWasFocused = document.activeElement?.matches('.cdp-brief-access .panel-locked-cta') ?? false;
    const focusedHref = this.focusedBriefHeadline();
    this.briefBody.replaceChildren();
    this.briefHeadlines = null;
    this.renderBriefContent(data);
    this.restoreBriefHeadlineFocus(focusedHref);
    // What the visitor can already use comes before the prompt for more.
    if (data.accessNotice) {
      const notice = this.el('div', 'cdp-brief-access');
      const message = data.accessNotice === 'sign-in' ? 'premium.signInToUnlock'
        : data.accessNotice === 'pro' ? 'premium.upgradeDesc' : 'countryBrief.briefUnavailable';
      notice.append(this.el('p', 'panel-locked-desc', t(message)));
      if (data.accessNotice === 'sign-in') {
        const button = this.el('button', 'panel-locked-cta', t('auth.signIn'));
        button.type = 'button';
        button.addEventListener('click', () => {
          void import('@/services/clerk')
            .then(({ openSignIn }) => openSignIn())
            .catch(() => showToast(t('countryBrief.briefUnavailable')));
        });
        notice.append(button);
      } else if (data.accessNotice === 'pro') {
        const link = this.el('a', 'panel-locked-cta', t('premium.upgradeToPro'));
        link.href = '/pro#pricing';
        notice.append(link);
      }
      this.briefBody.append(notice);
      if (accessWasFocused) notice.querySelector<HTMLElement>('.panel-locked-cta')?.focus({ preventScroll: true });
    }
    this.keepFocusInside(focusWasInside);
  }

  private focusedBriefHeadline(): string | null {
    const active = document.activeElement;
    return active && this.briefHeadlines?.contains(active) ? active.getAttribute('href') : null;
  }

  /** Returns focus to the same headline after a redraw, or to the nearest control left. */
  private restoreBriefHeadlineFocus(href: string | null): void {
    if (!href) return;
    const links = [...(this.briefHeadlines?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? [])];
    (links.find((link) => link.getAttribute('href') === href) ?? links[0] ?? this.closeButton).focus({ preventScroll: true });
  }

  /** Top headlines for a brief with no written assessment. The news may load after the brief. */
  private renderBriefHeadlines(): void {
    const slot = this.briefHeadlines;
    if (!slot) return;
    const focusedHref = this.focusedBriefHeadline();
    slot.replaceChildren();
    const headlines = this.currentHeadlines.slice(0, 3);
    slot.hidden = headlines.length === 0;
    if (headlines.length > 0) slot.append(this.el('h4', 'cdp-brief-headlines-title', t('countryBrief.topNews')));
    for (const item of headlines) {
      const row = this.el('a', 'cdp-brief-headline');
      const href = validateUrl(item.link);
      if (href) {
        row.setAttribute('href', href);
        row.setAttribute('target', '_blank');
        row.setAttribute('rel', 'noopener');
      }
      const displaySource = itemAttribution(item).publisher;
      row.append(
        this.el('span', 'cdp-news-title', withoutOwnSourceSuffix(decodeHtmlEntities(item.title), item.publisher?.trim() || item.source)),
        this.el('span', 'cdp-news-meta', `${displaySource} • ${this.formatRelativeTime(item.pubDate)}`),
      );
      slot.append(row);
    }
    this.restoreBriefHeadlineFocus(focusedHref);
  }

  private appendBriefHeadlines(): void {
    this.briefHeadlines = this.el('div', 'cdp-brief-headlines');
    this.briefBody?.append(this.briefHeadlines);
    this.renderBriefHeadlines();
  }

  private renderBriefContent(data: CountryIntelData): void {
    if (!this.briefBody) return;
    if (data.error || data.skipped || !data.brief) {
      this.currentBrief = null;
      this.currentBriefGeneratedAt = null;
      this.currentBriefCached = null;
      this.currentBriefIsSignalRows = false;
      if (data.accessNotice) this.appendBriefHeadlines();
      else this.briefBody.append(this.makeEmpty(data.error || data.reason || t('countryBrief.assessmentUnavailable')));
      return;
    }

    this.currentBrief = data.brief;
    this.currentBriefGeneratedAt = data.generatedAt ?? null;
    this.currentBriefCached = data.cached === true;
    this.currentBriefIsSignalRows = data.signalRows === true;

    const briefSources = collectBriefSources(data.sources ?? [], 6);
    // Signal rows have no sentence punctuation; summarizing them joined every
    // line into a single run-on paragraph.
    const signalRows = data.signalRows ? data.brief.split('\n') : null;
    const summary = signalRows ? signalRows.slice(0, 5).join('\n') : summarizeCountryBrief(data.brief);
    const summaryHtml = this.formatBrief(summary, briefSources, 0, data.evidence);
    const text = this.el('div', 'cdp-assessment-text cdp-summary-only');
    setTrustedHtml(text, trustedHtml(summaryHtml, "legacy direct innerHTML migration"));

    const metaTokens: string[] = [];
    if (data.cached) metaTokens.push('Cached');
    if (data.fallback && !data.accessNotice) metaTokens.push('Fallback');
    if (data.generatedAt) metaTokens.push(`Updated ${new Date(data.generatedAt).toLocaleTimeString(getLocale())}`);
    const meta = this.el('div', 'cdp-assessment-meta', metaTokens.join(' • '));
    this.briefBody.append(text, meta);
    const sourcesFooter = renderBriefSourcesFooter(briefSources, { className: 'cdp-brief-sources' })
      + renderBriefEvidenceFooter(data.evidence, { className: 'cdp-brief-sources cdp-brief-evidence' });
    if (sourcesFooter) {
      const summarySources = this.el('div', 'cdp-summary-only');
      setTrustedHtml(summarySources, trustedHtml(sourcesFooter, "legacy direct innerHTML migration"));
      this.briefBody.append(summarySources);
    }

    const expandedBrief = this.el('div', 'cdp-expanded-only');
    const fullText = this.el('div', 'cdp-assessment-text');
    setTrustedHtml(fullText, trustedHtml(this.formatBrief(data.brief, briefSources, this.currentHeadlineCount, data.evidence), "legacy direct innerHTML migration"));
    expandedBrief.append(fullText);
    if (sourcesFooter) {
      const sources = this.el('div', 'cdp-expanded-only');
      setTrustedHtml(sources, trustedHtml(sourcesFooter, "legacy direct innerHTML migration"));
      expandedBrief.append(sources);
    }
    this.briefBody.append(expandedBrief);
    if (signalRows) this.appendBriefHeadlines();
    if (!data.accessNotice || !signalRows || signalRows.length > 5 || sourcesFooter) {
      const readFull = this.el('button', 'cdp-inline-action cdp-summary-only', 'Read the full brief and sources ↗');
      readFull.type = 'button';
      readFull.addEventListener('click', () => this.presentation?.selectTopic('sources'));
      this.briefBody.append(readFull);
    }
  }

  /**
   * `renderSkeleton` clears `#deep-dive-content` before it appends the shell.
   * A throw in that gap used to leave the opaque sidebar open with only the
   * close button painted (#9710). Show a closeable error instead of that blank.
   */
  private recoverFailedOpen(): void {
    try {
      this.abortController.abort();
      this.abortController = new AbortController();
      this.currentCode = '__error__';
      this.currentName = null;
      this.currentScore = null;
      this.currentSignals = null;
      this.resetPanelContent();
      const wrapper = this.el('div', 'cdp-geo-error');
      wrapper.setAttribute('role', 'alert');
      wrapper.append(this.el('div', 'cdp-geo-error-msg', 'Country brief failed to open. Please try again.'));
      const actions = this.el('div', 'cdp-geo-error-actions');
      const closeBtn = this.el('button', 'cdp-geo-error-close', t('countryBrief.closeBtn')) as HTMLButtonElement;
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => this.hide(), { once: true });
      actions.append(closeBtn);
      wrapper.append(actions);
      this.content.append(wrapper);
      if (!this.isVisible()) this.open();
    } catch (recoveryError) {
      console.error('[CountryDeepDivePanel] open recovery failed:', recoveryError);
      try {
        this.hide();
      } catch {
        this.close();
        this.currentCode = null;
      }
    }
  }

  private renderLoading(): void {
    this.resetPanelContent();
    const loading = this.el('div', 'cdp-loading');
    loading.append(
      this.el('div', 'cdp-loading-title', t('countryBrief.identifying')),
      this.el('div', 'cdp-loading-line'),
      this.el('div', 'cdp-loading-line cdp-loading-line-short'),
    );
    this.content.append(loading);
  }

  private renderSkeleton(country: string, code: string, score: CountryScore | null, signals: CountrySignalCounts | null): void {
    this.resetPanelContent();

    const shell = this.el('div', 'cdp-shell');
    const header = this.el('header', 'cdp-header');
    const left = this.el('div', 'cdp-header-left');
    const flag = this.el('span', 'cdp-flag', CountryDeepDivePanel.toFlagEmoji(code));
    const titleWrap = this.el('div', 'cdp-title-wrap');
    const name = this.el('h2', 'cdp-country-name', country);
    const subtitle = this.el('div', 'cdp-country-subtitle', `WORLD MONITOR · COUNTRY BRIEF · ${code.toUpperCase()}`);
    titleWrap.append(subtitle, name);

    // `resetPanelContent` (called at the top of renderSkeleton) already
    // tore down the prior FollowButton's subscriptions; here we just
    // mount a fresh one for the new country.
    const followHost = this.el('span', 'cdp-follow-btn-host');
    followHost.dataset.country = code;
    const notifyHost = this.el('span', 'cdp-notify-link-host');
    if (this.source?.mode === 'host') {
      const link = this.el('a', 'cdp-action-btn', 'Follow / notifications on WorldMonitor') as HTMLAnchorElement;
      link.href = `https://www.worldmonitor.app/dashboard?c=${encodeURIComponent(code)}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      followHost.append(link);
    } else {
      const handle = renderFollowButton({
        countryCode: code,
        countryName: country,
        size: 'md',
      });
      setTrustedHtml(followHost, trustedHtml(handle.html, "legacy direct innerHTML migration"));
      this.followButtonTeardown = handle.attach(followHost);

      // U8 (degraded path) — "Notify me about this country" sub-action.
      // Visible only when the user is currently following this country.
      // The schema PR for `alertRules.countries` has NOT merged, so the
      // click just opens the existing notifications settings tab — no
      // pre-fill. See plan U8 R9 + the TODO inside notify-country-link.ts
      // for the future pre-fill injection point.
      notifyHost.dataset.country = code;
      const notifyHandle = renderNotifyCountryLink({
        countryCode: code,
        countryName: country,
      });
      setTrustedHtml(notifyHost, trustedHtml(notifyHandle.html, "legacy direct innerHTML migration"));
      this.notifyLinkTeardown = notifyHandle.attach(notifyHost);
    }

    left.append(flag, titleWrap, followHost, notifyHost);

    const right = this.el('div', 'cdp-header-right');

    const maxBtn = this.el('button', 'cdp-maximize-btn') as HTMLButtonElement;
    maxBtn.setAttribute('type', 'button');
    maxBtn.setAttribute('aria-label', 'Toggle maximize');
    setTrustedHtml(
      maxBtn,
      trustedHtml(
        this.isMaximizedState ? renderCollapseIconSvg(16) : renderExpandIconSvg(16),
        'country deep dive maximize icon',
      ),
    );
    maxBtn.addEventListener('click', () => {
      if (this.isMaximizedState) this.minimize();
      else this.maximize();
    });
    this.maximizeButton = maxBtn;

    const shareBtn = createShareLinkButton(t('components.countryBrief.shareLink'));
    shareBtn.addEventListener('click', () => {
      if (!this.currentCode || !this.currentName) return;
      const url = `${this.source?.mode === 'host' ? 'https://www.worldmonitor.app' : window.location.origin}/dashboard?c=${encodeURIComponent(this.currentCode)}`;
      void copyText(url).then((copied) => {
        if (copied) confirmShareLinkCopied(shareBtn);
      });
    });

    const storyButton = this.el('button', 'cdp-action-btn', 'Create story') as HTMLButtonElement;
    storyButton.setAttribute('type', 'button');
    storyButton.addEventListener('click', () => {
      void this.openOutput('story', storyButton);
    });

    const exportButton = this.el('button', 'cdp-action-btn', 'Export report ↗') as HTMLButtonElement;
    exportButton.setAttribute('type', 'button');
    exportButton.addEventListener('click', () => {
      void this.openOutput('report', exportButton);
    });
    const evidenceButton = this.el('button', 'cdp-action-btn cdp-evidence-export-btn', 'Evidence') as HTMLButtonElement;
    evidenceButton.setAttribute('type', 'button');
    evidenceButton.setAttribute('title', 'Export evidence bundle as Markdown (PRO)');
    evidenceButton.addEventListener('click', async () => {
      if (evidenceButton.disabled) return;
      if (!this.canRequestPremium()) {
        trackGateHit('evidence-export');
        showToast('Evidence export is available on Pro.');
        return;
      }
      const signal = this.signal;
      const code = this.currentCode;
      evidenceButton.disabled = true;
      try {
        const result = await this.exportEvidenceBundle(signal);
        if (!signal.aborted && this.signal === signal && this.currentCode === code && this.isVisible() && result) showToast(countryDownloadMessage(result));
      } catch {
        if (!signal.aborted && this.signal === signal && this.currentCode === code && this.isVisible()) showToast(countryDownloadMessage({ state: 'unconfirmed' }));
      } finally { evidenceButton.disabled = false; }
    });
    const decisionButton = this.el('button', 'cdp-action-btn', t('components.decisionBrief.title')) as HTMLButtonElement;
    decisionButton.type = 'button';
    decisionButton.addEventListener('click', () => {
      if (!this.canRequestPremium()) {
        trackGateHit('decision-brief');
        showToast(t('components.decisionBrief.locked'));
        return;
      }
      void this.openDecisionBrief(decisionButton);
    });
    const commodityButton = this.el('button', 'cdp-action-btn', t('components.decisionBrief.commodityTitle')) as HTMLButtonElement;
    commodityButton.type = 'button';
    commodityButton.addEventListener('click', () => {
      if (!this.canRequestPremium()) { trackGateHit('decision-brief'); showToast(t('components.decisionBrief.locked')); return; }
      void this.openDecisionBrief(commodityButton, true);
    });
    const moreActions = this.el('details', 'cdp-more-actions');
    const moreSummary = this.el('summary', 'cdp-action-btn', t('components.countryBrief.moreActions', { defaultValue: 'More actions' }));
    const secondaryActions = this.el('div', 'cdp-secondary-actions');
    secondaryActions.append(storyButton, exportButton, decisionButton, commodityButton);
    moreActions.append(moreSummary, secondaryActions);
    right.append(shareBtn, evidenceButton, maxBtn, moreActions);
    header.append(left, right);

    const scoreCard = this.el('section', 'cdp-card cdp-score-card');
    this.scoreCard = scoreCard;
    const top = this.el('div', 'cdp-score-top');
    const label = this.el('span', 'cdp-score-label', t('countryBrief.instabilityIndex'));
    const updated = this.el('span', 'cdp-updated', `Updated ${score?.lastUpdated ? this.shortDate(score.lastUpdated) : '—'}`);
    top.append(label, updated);
    scoreCard.append(top);

    if (score) {
      const band = ciiBandForLevel(score.level);
      const scoreRow = this.el('div', 'cdp-score-row');
      const value = this.el('div', `cdp-score-value cii-${band}`, `${score.score}/100`);
      const trend = this.el('div', `cdp-trend cii-${band}`, `${score.level} · ${this.trendArrow(score.trend)} ${score.trend}`);
      scoreRow.append(value, trend);
      scoreCard.append(scoreRow);
      scoreCard.append(this.renderComponentBars(score.components));
      scoreCard.append(this.el('p', 'cdp-measure-note', 'Higher means more instability.'));
    } else {
      scoreCard.append(this.makeEmpty(t('countryBrief.ciiUnavailable')));
    }

    const summaryGrid = this.el('div', 'cdp-summary-grid');
    summaryGrid.append(scoreCard, this.renderResilienceWidgetSlot(code));

    const bodyGrid = this.el('div', 'cdp-grid');
    const isPro = this.canRequestPremium();
    const [signalsCard, signalBody] = this.sectionCard('signals', t('countryBrief.activeSignals'));
    const [timelineCard, timelineBody] = this.sectionCard('timeline', t('countryBrief.timeline'));
    let historyCard: HTMLElement | undefined;
    let intelMemoryCard: HTMLElement | undefined;
    if (this.source?.mode !== 'host') {
      const [card, body] = this.sectionCard('history', t('countryHistory.title'));
      historyCard = card;
      new CountryHistory(body, code, this.signal);

      const [memoryCard, memoryBody] = this.sectionCard(
        'intelMemory',
        t('countryBrief.intelMemory.title'),
        t('countryBrief.intelMemory.help'),
      );
      intelMemoryCard = memoryCard;
      this.intelMemoryBody = memoryBody;
      memoryBody.append(isPro
        ? this.makeLoading(t('countryBrief.intelMemory.loading'))
        : this.makeProLocked(t('countryBrief.intelMemory.proLocked')));
    }
    const [newsCard, newsBody] = this.sectionCard('news', t('countryBrief.topNews'));
    const [militaryCard, militaryBody] = this.sectionCard('military', t('countryBrief.militaryActivity'));
    const [infraCard, infraBody] = this.sectionCard('infrastructure', t('countryBrief.infrastructure'));
    const [economicCard, economicBody] = this.sectionCard('economic', t('countryBrief.economicIndicators'));
    const [no2ActivityCard, no2ActivityBody] = this.sectionCard('activity', 'Industrial Activity', 'Direction of Sentinel-5P tropospheric NO2 over the latest 56-day window against the same dates in prior years, after a 10% dead band. Contains modified Copernicus Sentinel data.');
    this.no2ActivityBody = no2ActivityBody;
    no2ActivityBody.append(this.makeLoading('Loading NO2 activity\u2026'));
    const [housingCard, housingBody] = this.sectionCard(
      'housing',
      'Housing Cycle',
      'BIS quarterly real residential and commercial property price indices plus household debt service ratio — early-warning signals for credit / property cycle turns.',
    );
    const [marketsCard, marketsBody] = this.sectionCard('markets', t('countryBrief.predictionMarkets'));
    const [briefCard, briefBody] = this.sectionCard('assessment', t('countryBrief.intelBrief'));

    const [factsCard, factsBody] = this.sectionCard('facts', t('countryBrief.countryFacts'));
    this.factsBody = factsBody;
    factsBody.append(this.makeLoading(t('countryBrief.loadingFacts')));

    const [energyCard, energyBody] = this.sectionCard('energy', 'Energy Profile', 'Oil import dependency, chokepoint exposure, and energy shock data from JODI, IEA, and PortWatch.');
    this.energyBody = this.source?.mode === 'host' ? this.el('div', 'cdp-energy-metrics') : energyBody;
    if (this.source?.mode === 'host') {
      this.hostedAtlasBody = this.el('div', 'cdp-country-atlas');
      energyBody.append(this.energyBody, this.hostedAtlasBody);
    }
    this.energyBody.append(this.makeLoading('Loading energy data\u2026'));

    const [foodStocksCard, foodStocksBody] = this.sectionCard(
      'food',
      t('countryBrief.foodStocks'),
      t('countryBrief.foodStocksHelp'),
    );
    this.foodStocksBody = foodStocksBody;
    // Pro-gated like every other premium card in this panel. Firing the two
    // premium RPCs for a free user cost two guaranteed 401s per deep-dive open
    // and painted a dead "unavailable" card where the sibling cards show the
    // upgrade prompt.
    if (isPro) {
      foodStocksBody.append(this.makeLoading(t('countryBrief.loadingFoodStocks')));
      void this.renderFoodStocks(code, foodStocksBody);
    } else {
      foodStocksBody.append(this.makeProLocked(t('countryBrief.foodStocksProLocked')));
    }

    const [demographicsCard, demographicsBody] = this.sectionCard(
      'demographics',
      t('countryBrief.demographicsCapability.title'),
      t('countryBrief.demographicsCapability.help'),
    );
    this.demographicsBody = demographicsBody;
    if (isPro) {
      demographicsBody.append(this.makeLoading(t('countryBrief.demographicsCapability.loading')));
      void this.renderDemographicsCapability(code, demographicsBody);
    } else {
      demographicsBody.append(this.makeProLocked(t('countryBrief.demographicsCapability.proLocked')));
    }

    const [fiveFactorScorecardCard, fiveFactorScorecardBody] = this.sectionCard(
      'factors',
      t('countryBrief.fiveFactorScorecard.title'),
      t('countryBrief.fiveFactorScorecard.help'),
    );
    this.mountFiveFactorScorecard(code, fiveFactorScorecardBody);

    const [maritimeCard, maritimeBody] = this.sectionCard('maritime', 'Maritime Activity', 'Port-level tanker call volume and estimated import/export cargo weight over 30 days. Source: IMF PortWatch.');
    this.maritimeBody = maritimeBody;
    maritimeBody.append(this.makeLoading('Loading port activity\u2026'));

    const [tradeCard, tradeBody] = this.sectionCard('trade', 'Trade Exposure', 'Chokepoints most critical to this country\'s imports by sector');
    this.tradeExposureBody = tradeBody;
    tradeBody.append(this.makeLoading('Loading trade exposure\u2026'));

    const [costShockCalcCard, costShockCalcBody] = this.sectionCard(
      'scenario',
      'Cost Shock Calculator',
      'Model the per-sector added cost of a prolonged chokepoint closure. Drag the slider to change closure duration (1-90 days). Uses war risk premium + best bypass freight uplift × annual import value.',
    );
    this.costShockCalcBody = costShockCalcBody;
    costShockCalcBody.append(
      isPro ? this.makeLoading('Loading cost shock calculator\u2026') : this.makeProLocked('Upgrade to PRO for multi-sector cost shock modelling'),
    );

    const [productImportsCard, productImportsCardBody] = this.sectionCard('products', 'Product Imports', 'Top imported products by HS4 code with supplier breakdown and concentration risk.');
    this.productImportsBody = productImportsCardBody;
    productImportsCardBody.append(isPro ? this.makeLoading('Loading product data\u2026') : this.makeProLocked('Upgrade to PRO for product import data'));

    const [commodityVulnerabilityCard, commodityVulnerabilityCardBody] = this.sectionCard(
      'commodities',
      t('components.supplyVulnerability.title'),
      t('components.supplyVulnerability.help'),
    );
    this.commodityVulnerabilityBody = commodityVulnerabilityCardBody;
    commodityVulnerabilityCardBody.append(isPro
      ? this.makeLoading(t('components.supplyVulnerability.loading'))
      : this.makeProLocked(t('components.supplyVulnerability.proLocked')));

    const [debtCard, debtBody] = this.sectionCard('debt', 'National Debt', 'Government debt-to-GDP ratio, total debt, and year-over-year change in the ratio.');
    this.debtBody = debtBody;
    debtBody.append(isPro ? this.makeLoading('Loading debt data\u2026') : this.makeProLocked('Upgrade to PRO for national debt data'));

    const [sanctionsCard, sanctionsBody] = this.sectionCard('sanctions', 'Sanctions Pressure', 'Sanctioned entities, vessels, and aircraft linked to this country.');
    this.sanctionsBody = sanctionsBody;
    sanctionsBody.append(isPro ? this.makeLoading('Loading sanctions data\u2026') : this.makeProLocked('Upgrade to PRO for sanctions data'));

    const [comtradeCard, comtradeBody] = this.sectionCard('flows', 'Trade Flows', 'Top Comtrade trade flows sorted by value, with partner and commodity.');
    this.comtradeBody = comtradeBody;
    comtradeBody.append(isPro ? this.makeLoading('Loading trade flows\u2026') : this.makeProLocked('Upgrade to PRO for trade flow data'));

    const [tariffCard, tariffBody] = this.sectionCard('tariffs', 'Tariff Trends', 'Effective tariff rate and historical trend direction.');
    this.tariffBody = tariffBody;
    tariffBody.append(isPro ? this.makeLoading('Loading tariff data\u2026') : this.makeProLocked('Upgrade to PRO for tariff trend data'));


    this.signalsBody = signalBody;
    this.timelineBody = timelineBody;
    this.timelineBody.classList.add('cdp-timeline-mount');
    this.newsBody = newsBody;
    this.militaryBody = militaryBody;
    this.infrastructureBody = infraBody;
    this.economicBody = economicBody;
    let chinaSummaryCard: HTMLElement | null = null;
    // Drop any body left over from a previous China render so a non-China
    // country never keeps a detached summary body reachable.
    this.chinaSummaryBody = null;
    if (code.toUpperCase() === 'CN') {
      const [card, body] = this.sectionCard('china', t('countryBrief.china.title'), t('countryBrief.china.description'));
      card.classList.add('cdp-china-summary');
      card.setAttribute('aria-label', t('countryBrief.china.title'));
      this.chinaSummaryBody = body;
      this.renderChinaCountrySummary(
        CHINA_DECISION_SIGNAL_GROUP_IDS.map((id) => ({
          id,
          state: 'loading',
          signals: [],
        })),
      );
      chinaSummaryCard = card;
    }
    this.housingBody = housingBody;
    this.marketsBody = marketsBody;
    this.briefBody = briefBody;

    this.renderInitialSignals(signals);
    newsBody.append(this.makeLoading('Loading country headlines…'));
    militaryBody.append(this.makeLoading('Loading flights, vessels, and nearby bases…'));
    infraBody.append(this.makeLoading('Computing nearby critical infrastructure…'));
    economicBody.append(this.makeLoading('Loading available indicators…'));
    housingBody.append(this.makeLoading('Loading housing cycle data…'));
    marketsBody.append(this.makeLoading(t('countryBrief.loadingMarkets')));
    briefBody.append(this.makeLoading(t('countryBrief.generatingBrief')));

    bodyGrid.append(fiveFactorScorecardCard, factsCard, ...(chinaSummaryCard ? [chinaSummaryCard] : []), signalsCard, timelineCard, ...(historyCard ? [historyCard] : []), ...(intelMemoryCard ? [intelMemoryCard] : []), newsCard, militaryCard, sanctionsCard, economicCard, no2ActivityCard, housingCard, debtCard, comtradeCard, tariffCard, tradeCard, costShockCalcCard, productImportsCard, marketsCard, energyCard, maritimeCard, commodityVulnerabilityCard, foodStocksCard, infraCard, demographicsCard);
    const lead = this.el('div', 'cdp-overview-lead');
    lead.append(briefCard, summaryGrid);
    const softWallHost = this.buildSoftWallHost(country, code);
    if (softWallHost) {
      shell.append(header, softWallHost, lead, bodyGrid);
    } else {
      shell.append(header, lead, bodyGrid);
    }
    this.content.append(shell);
    const sectionOrder = [briefCard, ...Array.from(bodyGrid.children)];
    this.sections.sort((a, b) => sectionOrder.indexOf(a.card) - sectionOrder.indexOf(b.card));
    this.presentation = new CountryBriefPresentation(shell, this.sections);
  }

  private async renderFoodStocks(code: string, body: HTMLElement): Promise<void> {
    const requestId = ++this.foodStocksRequestId;
    const stillCurrent = (): boolean => requestId === this.foodStocksRequestId;
    try {
      // The generated client pulls variant/runtime, which read `location` at
      // import time. The country-brief harness is location-free, so skip the
      // import there instead of letting a late catch paint a detached node.
      if (typeof location === 'undefined') {
        if (stillCurrent()) body.replaceChildren(this.makeEmpty(t('countryBrief.foodStocksUnavailable')));
        return;
      }
      const { getFoodStocks } = await import('@/services/resilience');
      // allSettled, not all: the WORLD lookup is a shared comparison column, and
      // a gateway-level rejection on it alone (billing verification, rate limit,
      // Clerk token race) must not discard country data that arrived fine.
      const [countryResult, worldResult] = await Promise.allSettled([
        this.source ? this.source.food(code, this.signal) : getFoodStocks({ countryCode: code, signal: this.signal }),
        this.source ? this.source.food('WORLD', this.signal) : getFoodStocks({ countryCode: 'WORLD', signal: this.signal }),
      ]);
      if (!stillCurrent()) return;
      type FoodStocks = Awaited<ReturnType<typeof getFoodStocks>>;
      const settledValue = (r: PromiseSettledResult<FoodStocks>): FoodStocks | null => (
        r.status === 'fulfilled' ? r.value : null
      );
      // Both sides down is a genuine failure: rethrow so the catch reports it to
      // Sentry rather than silently painting an empty card.
      if (countryResult.status === 'rejected' && worldResult.status === 'rejected') {
        throw countryResult.reason;
      }
      const country = settledValue(countryResult);
      const world = settledValue(worldResult);
      if ((country?.unavailable ?? true) && (world?.unavailable ?? true)) {
        body.replaceChildren(this.makeEmpty(t('countryBrief.foodStocksUnavailable')));
        return;
      }
      const worldByCommodity = new Map(
        (world?.records ?? []).map((row) => [row.commodity, row]),
      );
      const rows = country?.records ?? [];
      if (rows.length === 0) {
        body.replaceChildren(this.makeEmpty(t('countryBrief.foodStocksUnavailable')));
        return;
      }

      const table = this.el('table', 'cdp-food-stocks');
      const head = this.el('thead', '');
      const headRow = this.el('tr', '');
      for (const label of [
        t('countryBrief.foodStocksCommodity'),
        t('countryBrief.foodStocksMarketingYear'),
        t('countryBrief.foodStocksRatio'),
        t('countryBrief.foodStocksWorld'),
      ]) {
        headRow.append(this.el('th', '', label));
      }
      head.append(headRow);
      const tbody = this.el('tbody', '');
      for (const rec of rows) {
        const tr = this.el('tr', '');
        const worldRec = worldByCommodity.get(rec.commodity);
        const worldRatio = this.formatStocksToUse(worldRec?.stocksToUse, worldRec);
        const worldLabel = worldRatio !== '—' && worldRec?.marketingYear
          ? `${worldRatio} (${worldRec.marketingYear})`
          : worldRatio;
        tr.append(
          this.el('td', '', this.foodStockCommodityLabel(rec.commodity)),
          this.el('td', '', rec.marketingYear || '—'),
          this.el('td', '', this.formatStocksToUse(rec.stocksToUse, rec)),
          this.el('td', '', worldLabel),
        );
        tbody.append(tr);
      }
      table.append(head, tbody);
      if (stillCurrent()) body.replaceChildren(table);
    } catch (error) {
      console.warn('[CountryDeepDivePanel] food stocks load failed', error);
      // An aborted request is an expected panel-close/country-switch, not a fault.
      const aborted = (error as { name?: string })?.name === 'AbortError' || this.signal.aborted;
      if (!aborted) {
        this.captureCountryDeepDiveLoadFailure(error, code, {
          message: 'Food stocks load failed',
          widget: 'food-stocks',
        });
      }
      if (stillCurrent()) {
        if (error instanceof CountrySectionError && error.state === 'locked') this.setSectionFailure('food', 'locked', error.message);
        else this.setSectionFailure('food', 'unavailable', t('countryBrief.foodStocksUnavailable'));
      }
    }
  }

  private async renderDemographicsCapability(code: string, body: HTMLElement): Promise<void> {
    const requestId = ++this.demographicsCapabilityRequestId;
    const stillCurrent = (): boolean => requestId === this.demographicsCapabilityRequestId;
    const signal = this.signal;
    try {
      if (typeof location === 'undefined') {
        if (stillCurrent()) body.replaceChildren(this.makeEmpty(t('countryBrief.demographicsCapability.unavailable')));
        return;
      }
      const { getDemographicsCapability } = await import('@/services/resilience');
      if (!stillCurrent() || signal.aborted) return;
      const data = await (this.source ? this.source.demographics(code, signal) : getDemographicsCapability({ countryCode: code, signal }));
      if (!stillCurrent()) return;
      if (!data.available) {
        body.replaceChildren(this.makeEmpty(t('countryBrief.demographicsCapability.unavailable')));
        return;
      }
      body.replaceChildren(renderDemographicsCapabilitySection(
        data,
        (label, value, chipClass) => this.metric(label, value, chipClass),
        t,
      ));
    } catch (error) {
      const aborted = (error as { name?: string })?.name === 'AbortError' || signal.aborted || !stillCurrent();
      if (!aborted) {
        console.warn('[CountryDeepDivePanel] demographics capability load failed', error);
        this.captureCountryDeepDiveLoadFailure(error, code, {
          message: 'Demographics capability load failed',
          widget: 'demographics-capability',
        });
      }
      if (stillCurrent()) this.setSectionFailure('demographics', error instanceof CountrySectionError ? error.state : 'unavailable', t('countryBrief.demographicsCapability.unavailable'));
    }
  }

  // Free for everyone (#9742) — unlike its Pro siblings on this panel, this
  // section needs no auth/entitlement gate or resync on sign-in/upgrade.
  private mountFiveFactorScorecard(code: string, body: HTMLElement): void {
    this.tearDownFiveFactorScorecard();
    this.fiveFactorScorecardBody = body;
    body.replaceChildren(this.makeLoading(t('countryBrief.fiveFactorScorecard.loading')));
    const accessController = new AbortController();
    this.fiveFactorScorecardAbortController = accessController;
    void this.renderFiveFactorScorecard(code, body, accessController.signal);
  }

  private tearDownFiveFactorScorecard(): void {
    this.fiveFactorScorecardRequestId += 1;
    this.fiveFactorScorecardAbortController?.abort();
    this.fiveFactorScorecardAbortController = null;
    this.fiveFactorScorecardBody = null;
  }

  private async renderFiveFactorScorecard(code: string, body: HTMLElement, accessSignal: AbortSignal): Promise<void> {
    const requestId = ++this.fiveFactorScorecardRequestId;
    const stillCurrent = (): boolean => requestId === this.fiveFactorScorecardRequestId
      && this.currentCode === code
      && this.fiveFactorScorecardBody === body;
    const signal = this.signal;
    try {
      if (typeof location === 'undefined') {
        if (stillCurrent()) body.replaceChildren(this.makeEmpty(t('countryBrief.fiveFactorScorecard.unavailable')));
        return;
      }
      const { getFiveFactorScorecard } = await import('@/services/scorecard');
      if (!stillCurrent() || signal.aborted || accessSignal.aborted) return;
      const response = await (this.source ? this.source.factors(code, combineAbortSignals([signal, accessSignal])) : getFiveFactorScorecard(code, combineAbortSignals([signal, accessSignal])));
      if (!stillCurrent()) return;
      body.replaceChildren(renderFiveFactorScorecardSection(response, t));
    } catch (error) {
      const cancelled = signal.aborted || accessSignal.aborted || !stillCurrent();
      if (!cancelled) {
        console.warn('[CountryDeepDivePanel] five-factor scorecard load failed', error);
        this.captureCountryDeepDiveLoadFailure(error, code, {
          message: 'Five-factor scorecard load failed',
          widget: 'five-factor-scorecard',
        });
      }
      if (stillCurrent()) {
        this.setSectionFailure('factors', error instanceof CountrySectionError ? error.state : 'unavailable', t('countryBrief.fiveFactorScorecard.unavailable'));
      }
    } finally {
      if (this.fiveFactorScorecardAbortController?.signal === accessSignal) {
        this.fiveFactorScorecardAbortController = null;
      }
    }
  }

  private captureCountryDeepDiveLoadFailure(
    error: unknown,
    countryCode: string,
    details: { message: string; widget: string },
  ): void {
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    const denial = status === 401 || status === 403;
    // The gateway's own 401/403 bodies are JSON. An HTML denial body came from
    // the hosting platform, which refused the request (VPN and hosting IPs)
    // before it reached our code. The account and this panel play no part,
    // so there is nothing to diagnose (WORLDMONITOR-12A/147).
    if (denial && isHtmlBody((error as { body?: unknown }).body)) return;
    enqueueSentryCall((Sentry) => {
      Sentry.addBreadcrumb?.({
        category: 'country-deep-dive',
        level: 'warning',
        message: details.message,
        data: { countryCode },
      });
      // Callers skip cancellations, so anything reaching here is a real load
      // failure. The `kind` tag claims it for beforeSend: a scorecard deadline
      // or a network failure arrives with zero frames (`signal timed out`,
      // `Failed to fetch`) and would otherwise be dropped as extension noise.
      //
      // A gateway 401/403 is the one failure this panel cannot diagnose from
      // the event alone. Premium widgets fetch once `hasPremiumAccess()` is
      // true, so a denial there means the client's premium belief and the
      // credential the premium injector attached disagreed. The scorecard is
      // free (#9742), so for it a denial means the gateway refused the request
      // for another reason. Record the arm that granted access and the client's
      // own entitlement belief; together they separate "a browser-local key
      // unlocked the panel" from "the Clerk session lapsed mid-flight".
      //
      // Denials ONLY. A deadline or a network failure says nothing about the
      // account, and widening this to every failure would both attach account
      // state to unrelated events and break the exact tag-shape assertion in
      // tests/five-factor-scorecard-ui-registration.test.mjs, which is the
      // preservation control for the deadline capture.
      Sentry.captureException?.(error instanceof Error ? error : new Error(String(error)), {
        tags: {
          kind: 'country_deep_dive_load_failed',
          surface: 'country-deep-dive',
          widget: details.widget,
          ...(denial ? { status: String(status), premium_grant: readPremiumAccessGrant(getAuthState()) } : {}),
        },
        extra: denial
          ? { countryCode, entitlementBelief: readClientEntitlementBelief(getAuthState()) }
          : { countryCode },
      });
    });
  }

  private formatStocksToUse(
    ratio: number | undefined,
    rec?: { source?: string; endingStocksTmt?: number; totalUseTmt?: number; hasStocksToUse?: boolean },
  ): string {
    // Presence first. Everything below is a heuristic over a coerced zero; this
    // is the server telling us outright whether the number is a measurement.
    // USDA estimates ending stocks only for selected countries, so a minor
    // producer with real production and consumption but no stocks series used
    // to render a confident "0.0%" here — the most alarming value the card can
    // show, from data that was never measured.
    if (rec?.hasStocksToUse === false) return '—';
    if (rec?.source === 'faostat') return '—';
    if (ratio == null || !Number.isFinite(ratio) || ratio < 0) return '—';
    if (ratio === 0 && !(Number(rec?.totalUseTmt) > 0)) return '—';
    return `${(ratio * 100).toFixed(1)}%`;
  }

  private foodStockCommodityLabel(slug: string): string {
    const key = `countryBrief.commodities.${slug}`;
    const translated = t(key);
    return translated === key ? slug : translated;
  }

  private destroyResilienceWidget(): void {
    this.resilienceWidgetRequestId += 1;
    this.resilienceWidget?.destroy();
    this.resilienceWidget = null;
    this.pendingResilienceEnergyMix = null;
  }

  private renderResilienceWidgetSlot(code: string): HTMLElement {
    const slot = this.el('div', 'cdp-card resilience-widget');
    slot.append(this.makeLoading(t('countryBrief.loadingResilienceScore')));
    const requestId = ++this.resilienceWidgetRequestId;

    const renderFallback = (error: unknown) => {
      if (requestId !== this.resilienceWidgetRequestId) return;
      this.resilienceWidget?.destroy();
      this.resilienceWidget = null;
      console.warn('[CountryDeepDivePanel] Failed to load resilience widget', error);
      this.captureCountryDeepDiveLoadFailure(error, code, {
        message: 'Resilience widget lazy load failed',
        widget: 'resilience',
      });
      slot.replaceChildren(this.makeEmpty(t('countryBrief.resilienceScoreUnavailable')));
    };

    this.hostedResilienceRead = import('@/components/ResilienceWidget')
      .then(({ ResilienceWidget }) => {
        if (requestId !== this.resilienceWidgetRequestId) return;
        if (typeof ResilienceWidget !== 'function') throw new Error('ResilienceWidget export is unavailable.');
        const widget = new ResilienceWidget(code, this.source?.mode === 'host' ? { load: country => this.source!.resilience(country, this.signal) } : undefined);
        try {
          if (this.pendingResilienceEnergyMix) {
            widget.setEnergyMix(this.pendingResilienceEnergyMix);
          }
          this.replaceResilienceSlot(slot, widget.getElement());
          this.resilienceWidget = widget;
        } catch (error) {
          widget.destroy();
          throw error;
        }
      })
      .catch(renderFallback);

    return slot;
  }

  private replaceResilienceSlot(slot: HTMLElement, next: HTMLElement): void {
    if (typeof slot.replaceWith === 'function') {
      slot.replaceWith(next);
      return;
    }
    if (typeof slot.parentNode?.replaceChild === 'function') {
      slot.parentNode.replaceChild(next, slot);
      return;
    }
    if (typeof slot.parentNode?.insertBefore === 'function' && typeof slot.parentNode?.removeChild === 'function') {
      slot.parentNode.insertBefore(next, slot);
      slot.parentNode.removeChild(slot);
    }
  }

  private buildSoftWallHost(country: string, code: string): HTMLElement | null {
    if (this.source?.mode === 'host') return null;
    this.softWallAuthUnsub?.();
    const softWall = createCountryBriefSoftWall({
      country,
      code,
      onRestoreFocus: () => {
        this.closeButton.focus();
      },
    });
    this.softWallAuthUnsub = () => softWall.destroy();
    return softWall.element;
  }

  private tearDownFollowButton(): void {
    if (this.followButtonTeardown) {
      try {
        this.followButtonTeardown();
      } catch {
        /* swallow */
      }
      this.followButtonTeardown = null;
    }
    if (this.notifyLinkTeardown) {
      try {
        this.notifyLinkTeardown();
      } catch {
        /* swallow */
      }
      this.notifyLinkTeardown = null;
    }
    if (this.softWallAuthUnsub) {
      try {
        this.softWallAuthUnsub();
      } catch {
        /* swallow */
      }
      this.softWallAuthUnsub = null;
    }
  }

  private resetPanelContent(): void {
    this.currentSignalDetails = null;
    this.outputClose?.();
    this.presentation?.destroy();
    this.presentation = null;
    this.sections = [];
    this.foodStocksRequestId++;
    this.demographicsCapabilityRequestId++;
    this.foodStocksBody = null;
    this.demographicsBody = null;
    this.tearDownFiveFactorScorecard();
    this.destroyResilienceWidget();
    this.destroyIntelMemory();
    this.intelMemoryBody = null;
    this.tearDownFollowButton();
    this.selectedSectorHs2 = null;
    this.sectorBypassAbort?.abort();
    this.sectorBypassAbort = null;
    this.cachedTradeExposureData = null;
    this.cachedSectors = [];
    this.map?.clearHighlightedRoute();
    this.scoreCard = null;
    this.briefHeadlines = null;
    this.imageryContext.replaceChildren();
    this.reservoirContext = null;
    this.reservoirContextEl?.remove();
    this.currentMilitarySummary = null;
    this.defenseIndustrialFailure = null;
    this.currentDefenseIndustrial = null;
    this.defenseIndustrialBody = null;
    this.energyBody = null;
    this.hostedAtlasBody = null;
    this.maritimeBody = null;
    this.tradeExposureBody = null;
    this.chinaSummaryBody = null;
    this.productImportsBody = null;
    this.commodityVulnerabilityBody = null;
    this.debtBody = null;
    this.housingBody = null;
    this.sanctionsBody = null;
    this.comtradeBody = null;
    this.tariffBody = null;
    this.costShockCalcAbort?.abort();
    this.costShockCalcAbort = null;
    if (this.costShockCalcDebounceTimer) {
      clearTimeout(this.costShockCalcDebounceTimer);
      this.costShockCalcDebounceTimer = null;
    }
    this.costShockCalcBody = null;
    this.costShockCalcTable = null;
    this.costShockCalcDurationLabel = null;
    this.costShockCalcTotalLabel = null;
    this.costShockCalcPrimaryChokepoint = null;
    this.costShockCalcClosureDays = 30;
    this.costShockCalcResultDays = null;
    this.costShockCalcStatus = null;
    this.content.replaceChildren();
  }

  private buildSignalChipsElement(signals: CountrySignalCounts | null): HTMLElement {
    const chips = this.el('div', 'cdp-signal-chips');
    if (!signals) { chips.append(this.makeEmpty('Dashboard signal observations are unavailable in this host.')); return chips; }
    this.addSignalChip(chips, signals.criticalNews, t('countryBrief.chips.criticalNews'), '🚨', 'conflict');
    this.addSignalChip(chips, signals.protests, t('countryBrief.chips.protests'), '📢', 'protest');
    this.addSignalChip(chips, signals.militaryFlights, t('countryBrief.chips.militaryAir'), '✈️', 'military', `${signals.militaryFlights ?? 'unknown'} near · ${signals.militaryFlightsInCountry ?? 'unknown'} inside borders`);
    this.addSignalChip(chips, signals.militaryVessels, t('countryBrief.chips.navalVessels'), '⚓', 'military', `${signals.militaryVessels ?? 'unknown'} near · ${signals.militaryVesselsInCountry ?? 'unknown'} inside borders`);
    this.addSignalChip(chips, signals.outages, t('countryBrief.chips.outages'), '🌐', 'outage');
    this.addSignalChip(chips, signals.aisDisruptions, t('countryBrief.chips.aisDisruptions'), '🚢', 'outage');
    this.addSignalChip(chips, signals.satelliteFires, t('countryBrief.chips.satelliteFires'), '🔥', 'climate');
    this.addSignalChip(chips, signals.radiationAnomalies, 'Radiation anomalies', '☢️', 'outage');
    if (signals.temporalAnomalies === null) {
      chips.append(this.makeSignalChip(`⏱️ ${t('countryBrief.chips.temporalUnavailable')}`, 'outage'));
    } else {
      this.addSignalChip(chips, signals.temporalAnomalies, t('countryBrief.chips.temporalAnomalies'), '⏱️', 'outage');
    }
    this.addSignalChip(chips, signals.cyberThreats, t('countryBrief.chips.cyberThreats'), '🛡️', 'conflict');
    this.addSignalChip(chips, signals.thermalEscalations, 'Thermal escalations', '🌡️', 'climate');
    this.addSignalChip(chips, signals.earthquakes, t('countryBrief.chips.earthquakes'), '🌍', 'quake');
    if (signals.displacementOutflow === null) {
      chips.append(this.makeSignalChip(`🌊 ${t('countryBrief.chips.displaced')} unavailable`, 'unavailable'));
    } else if (signals.displacementOutflow > 0) {
      const fmt = signals.displacementOutflow >= 1_000_000
        ? `${(signals.displacementOutflow / 1_000_000).toFixed(1)}M`
        : `${(signals.displacementOutflow / 1000).toFixed(0)}K`;
      chips.append(this.makeSignalChip(`🌊 ${fmt} ${t('countryBrief.chips.displaced')}`, 'displacement'));
    }
    this.addSignalChip(chips, signals.climateStress, t('countryBrief.chips.climateStress'), '🌡️', 'climate');
    this.addSignalChip(chips, signals.conflictEvents, t('countryBrief.chips.conflictEvents'), '⚔️', 'conflict');
    this.addSignalChip(chips, signals.activeStrikes, t('countryBrief.chips.activeStrikes'), '💥', 'conflict');
    if (signals.travelAdvisories === null) {
      chips.append(this.makeSignalChip(`⚠️ ${t('countryBrief.chips.advisory')} unavailable`, 'unavailable'));
    } else if (signals.travelAdvisories > 0 && signals.travelAdvisoryMaxLevel) {
      const advLabel = signals.travelAdvisoryMaxLevel === 'do-not-travel' ? t('countryBrief.chips.doNotTravel')
        : signals.travelAdvisoryMaxLevel === 'reconsider' ? t('countryBrief.chips.reconsiderTravel')
        : signals.travelAdvisoryMaxLevel === 'normal' ? t('countryBrief.chips.normalPrecautions')
        : signals.travelAdvisoryMaxLevel === 'info' ? t('components.securityAdvisories.levels.info')
        : t('countryBrief.chips.exerciseCaution');
      chips.append(this.makeSignalChip(`⚠️ ${signals.travelAdvisories} ${t('countryBrief.chips.advisory')}: ${advLabel}`, 'advisory'));
    } else {
      this.addSignalChip(chips, signals.travelAdvisories, t('countryBrief.chips.advisory'), '⚠️', 'advisory');
    }
    this.addSignalChip(chips, signals.orefSirens, t('countryBrief.chips.activeSirens'), '🚨', 'conflict');
    this.addSignalChip(chips, signals.ukraineSirens === undefined ? 0 : signals.ukraineSirens, t('countryBrief.chips.activeSirens'), '🚨', 'conflict');
    this.addSignalChip(chips, signals.orefHistory24h, t('countryBrief.chips.sirens24h'), '🕓', 'conflict');
    this.addSignalChip(chips, signals.aviationDisruptions, t('countryBrief.chips.aviationDisruptions'), '🚫', 'outage');
    this.addSignalChip(chips, signals.gpsJammingHexes, t('countryBrief.chips.gpsJammingZones'), '📡', 'outage');
    return chips;
  }

  private renderInitialSignals(signals: CountrySignalCounts | null): void {
    if (!this.signalsBody) return;
    this.signalsBody.replaceChildren();
    if (!signals) { this.signalsBody.append(this.makeEmpty('Dashboard signal observations are unavailable in this host.')); return; }

    const chips = this.buildSignalChipsElement(signals);
    this.signalsBody.append(chips);

    this.signalBreakdownBody = this.el('div', 'cdp-signal-breakdown');
    this.signalRecentBody = this.el('div', 'cdp-signal-recent');
    this.signalsBody.append(this.signalBreakdownBody, this.signalRecentBody);

    if (this.qualifiedCountrySignals?.countryCode === this.currentCode) this.updateQualifiedCountrySignals(this.qualifiedCountrySignals);
    else if (this.currentSignalDetails && this.currentSignalDetails !== 'unavailable') this.updateSignalDetails(this.currentSignalDetails);
    else this.signalBreakdownBody.append(this.makeEmpty('Aggregate severity and recent high-severity observations are unavailable. Qualified country observations are loading.'));
  }

  private addSignalChip(container: HTMLElement, count: number | null, label: string, icon: string, cls: string, tooltip?: string): void {
    if (count === null) { container.append(this.makeSignalChip(`${icon} ${label} unavailable`, 'unavailable')); return; }
    if (count <= 0) return;
    container.append(this.makeSignalChip(`${icon} ${count} ${label}`, cls, tooltip));
  }

  private makeSignalChip(text: string, cls: string, tooltip?: string): HTMLElement {
    const chip = this.el('span', `cdp-signal-chip chip-${cls}`, text);
    if (tooltip) chip.title = tooltip;
    return chip;
  }

  private renderComponentBars(components: CountryScore['components']): HTMLElement {
    const wrap = this.el('div', 'cdp-components');
    const items = [
      { label: t('countryBrief.components.unrest'), value: components.unrest, icon: '📢' },
      { label: t('countryBrief.components.conflict'), value: components.conflict, icon: '⚔' },
      { label: t('countryBrief.components.security'), value: components.security, icon: '🛡️' },
      { label: t('countryBrief.components.information'), value: components.information, icon: '📡' },
    ];
    for (const item of items) {
      const row = this.el('div', 'cdp-score-row');
      const icon = this.el('span', 'cdp-comp-icon', item.icon);
      const label = this.el('span', 'cdp-comp-label', item.label);
      const barOuter = this.el('div', 'cdp-comp-bar');
      const pct = Math.min(100, Math.max(0, item.value));
      const color = pct >= 70 ? getCSSColor('--semantic-critical')
        : pct >= 50 ? getCSSColor('--semantic-high')
        : pct >= 30 ? getCSSColor('--semantic-elevated')
        : getCSSColor('--semantic-normal');
      const barFill = this.el('div', 'cdp-comp-fill');
      barFill.style.width = `${pct}%`;
      barFill.style.background = color;
      barOuter.append(barFill);
      const val = this.el('span', 'cdp-comp-val', String(Math.round(item.value)));
      row.append(icon, label, barOuter, val);
      wrap.append(row);
    }
    return wrap;
  }

  private renderSignalBreakdown(details: CountryDeepDiveSignalDetails): void {
    if (!this.signalBreakdownBody) return;
    this.signalBreakdownBody.replaceChildren();

    this.signalBreakdownBody.append(
      this.metric(t('countryBrief.levels.critical'), String(details.critical), 'cdp-chip-danger'),
      this.metric(t('countryBrief.levels.high'), String(details.high), 'cdp-chip-warn'),
      this.metric(t('countryBrief.levels.moderate'), String(details.medium), 'cdp-chip-neutral'),
      this.metric(t('countryBrief.levels.low'), String(details.low), 'cdp-chip-success'),
    );
  }

  private renderRecentSignals(items: CountryDeepDiveSignalItem[]): void {
    if (!this.signalRecentBody) return;
    this.signalRecentBody.replaceChildren();

    if (items.length === 0) {
      this.signalRecentBody.append(this.makeEmpty(t('countryBrief.noSignals')));
      return;
    }

    for (const item of items.slice(0, 3)) {
      const row = this.el('div', 'cdp-signal-item');
      const line = this.el('div', 'cdp-signal-line');
      line.append(
        this.badge(item.type, 'cdp-type-badge'),
        this.badge(item.severity.toUpperCase(), `cdp-severity-badge sev-${item.severity}`),
      );
      const desc = this.el('div', 'cdp-signal-desc', item.description);
      const ts = this.el('div', 'cdp-signal-time', item.timestamp ? this.formatRelativeTime(item.timestamp) : 'Source time unknown');
      if (item.source) row.append(this.el('div', 'cdp-economic-source', item.source));
      row.append(line, desc, ts);
      this.signalRecentBody.append(row);
    }
  }

  private renderEconomicIndicators(): void {
    if (!this.economicBody) return;
    this.economicBody.replaceChildren();

    if (this.economicIndicators.length === 0) {
      this.economicBody.append(this.makeEmpty(t('countryBrief.noIndicators')));
      return;
    }

    for (const indicator of this.economicIndicators.slice(0, 6)) {
      const row = this.el('div', 'cdp-economic-item');
      const top = this.el('div', 'cdp-economic-top');
      const isMarketRow = indicator.label === 'Stock Index' || indicator.label === 'Weekly Momentum';
      const trendClass = isMarketRow ? `trend-market-${indicator.trend}` : `trend-${indicator.trend}`;
      top.append(
        this.el('span', 'cdp-economic-label', indicator.label),
        this.el('span', `cdp-trend-token ${trendClass}`, this.trendArrowFromDirection(indicator.trend)),
      );
      const value = this.el('div', 'cdp-economic-value', indicator.value);
      row.append(top, value);
      if (indicator.source) {
        row.append(this.el('div', 'cdp-economic-source', indicator.source));
      }
      this.economicBody.append(row);
    }
  }

  private renderChinaCountrySummary(groups: ChinaCountrySummaryGroup[]): void {
    if (!this.chinaSummaryBody) return;

    // The group <section>s are aria-live regions. They must stay in the DOM
    // across updates — screen readers only announce mutations *inside* an
    // existing live region, so tearing the sections down and rebuilding them
    // (the old replaceChildren-the-card approach) meant state transitions
    // like loading→stale were never announced.
    let grid = this.chinaSummaryBody.querySelector<HTMLElement>('.cdp-china-summary-grid');
    if (!grid) {
      this.chinaSummaryBody.replaceChildren();
      grid = this.el('div', 'cdp-china-summary-grid');
      this.chinaSummaryBody.append(grid);
    }

    for (const group of groups) {
      let section = grid.querySelector<HTMLElement>(`[data-group-id="${group.id}"]`);
      if (!section) {
        section = this.el('section', 'cdp-china-summary-group');
        section.setAttribute('data-group-id', group.id);
        section.setAttribute('role', 'status');
        section.setAttribute('aria-live', 'polite');
        grid.append(section);
      }

      // Manager updates push the full five-group snapshot each time any one
      // group resolves; skip untouched groups so unchanged content is not
      // re-announced on every sibling resolution.
      const revision = JSON.stringify(group);
      if (section.dataset.revision === revision) continue;
      section.dataset.revision = revision;

      const groupLabel = this.chinaSummaryGroupLabel(group.id);
      const stateLabel = t(`countryBrief.china.status.${group.state}`);
      section.className = `cdp-china-summary-group cdp-china-summary-group--${group.state}`;
      section.setAttribute('aria-label', `${groupLabel}: ${stateLabel}`);

      const heading = this.el('div', 'cdp-china-summary-heading');
      heading.append(
        this.el('h4', 'cdp-china-summary-title', groupLabel),
        this.el('span', 'cdp-china-summary-state', stateLabel),
      );
      const children: HTMLElement[] = [heading];

      if (group.signals.length === 0) {
        children.push(this.el(
          'div',
          'cdp-china-summary-empty',
          formatChinaSignalText(group.unavailableReason || t(`countryBrief.china.status.${group.state}`)),
        ));
      } else {
        for (const signal of group.signals) {
          const item = this.el('div', 'cdp-china-summary-signal');
          if (signal.stale) item.dataset.stale = 'true';
          item.append(
            this.el('div', 'cdp-china-summary-signal-label', ['policy-enforcement', 'corporate-disclosures'].includes(group.id) ? signal.label : formatChinaSignalText(signal.label)),
            this.el('div', 'cdp-china-summary-signal-value', formatChinaSignalText(signal.value)),
          );
          if (signal.observedAt) {
            item.append(this.el('div', 'cdp-china-summary-attribution', `${t('countryBrief.china.observed')} ${signal.observedAt}`));
          }
          if (signal.publishedAt) {
            item.append(this.el('div', 'cdp-china-summary-attribution', `${t('countryBrief.china.published')} ${signal.publishedAt}`));
          }
          if (signal.effectiveAt) {
            item.append(this.el('div', 'cdp-china-summary-attribution', `${t('countryBrief.china.effective')} ${signal.effectiveAt}`));
          }
          if (signal.sectors?.length) {
            item.append(this.el('div', 'cdp-china-summary-attribution', `${t('countryBrief.china.sectors')} ${signal.sectors.join(', ')}`));
          }
          if (signal.entities?.length) {
            item.append(this.el('div', 'cdp-china-summary-attribution', `${t('countryBrief.china.entities')} ${signal.entities.join(', ')}`));
          }
          if (signal.translationState) {
            item.append(this.el('div', 'cdp-china-summary-attribution', `${t('countryBrief.china.translation')} ${signal.translationState}`));
          }
          const sourceAttribution = this.el('div', 'cdp-china-summary-attribution');
          const sourcePrefix = `${t('countryBrief.china.source')} `;
          const safeHref = signal.sourceUrl ? validateUrl(signal.sourceUrl) : '';
          if (safeHref) {
            sourceAttribution.append(document.createTextNode(sourcePrefix));
            const sourceLink = this.el('a', 'cdp-china-summary-source-link', signal.source);
            sourceLink.setAttribute('href', safeHref);
            sourceLink.setAttribute('target', '_blank');
            sourceLink.setAttribute('rel', 'noopener noreferrer');
            sourceAttribution.append(sourceLink);
          } else {
            sourceAttribution.textContent = `${sourcePrefix}${signal.source}`;
          }
          item.append(sourceAttribution);
          children.push(item);
        }
        if (group.unavailableReason) {
          children.push(this.el('div', 'cdp-china-summary-note', formatChinaSignalText(group.unavailableReason)));
        }
      }
      section.replaceChildren(...children);
    }
  }

  private chinaSummaryGroupLabel(id: ChinaCountrySummaryGroupId): string {
    const keys: Record<ChinaCountrySummaryGroupId, string> = {
      macro: 'macroSignals',
      'policy-enforcement': 'policyEvents',
      'cross-strait-activity': 'crossStraitActivity',
      'corporate-disclosures': 'corporateDisclosures',
      'corridor-conditions': 'corridorConditions',
      'activity-nowcast': 'activityNowcast',
    };
    return t(`countryBrief.china.${keys[id]}`);
  }

  private highlightInfrastructure(type: AssetType): void {
    if (!this.map) {
      this.infrastructureBody?.querySelector<HTMLElement>('.cdp-expanded-only')?.classList.remove('cdp-expanded-only');
      return;
    }
    const assets = this.infrastructureByType.get(type) ?? [];
    if (assets.length === 0) return;
    this.map.flashAssets(type, assets.map((asset) => asset.id));
  }

  /**
   * A rebuild of a visible brief removes its controls. If one of them had
   * focus, focus would drop to the page, so it moves to the close button.
   * Focus on a control that survives, or outside the brief, stays put.
   */
  private keepFocusInside(focusWasInside: boolean): void {
    if (!focusWasInside || !this.panel.classList.contains('active')) return;
    if (!this.panel.contains(document.activeElement)) this.closeButton.focus();
  }

  /**
   * A map click or map menu is opening this brief. A closed brief saves its
   * return target when it opens (the map, which the caller has just focused).
   * A visible brief reloads in place without reopening, so it takes the map
   * as its return target now, and focus moves into the brief as on a first
   * open. Background refreshes don't call this, so they never move focus.
   */
  public returnFocusTo(target: HTMLElement): void {
    if (!this.panel.classList.contains('active')) return;
    this.lastFocusedElement = target;
    requestAnimationFrame(() => {
      if (this.panel.classList.contains('active') && !this.panel.contains(document.activeElement)) this.closeButton.focus();
    });
  }

  /** Returns true when the panel was closed and is now open. */
  private open(): boolean {
    if (this.panel.classList.contains('active')) return false;
    this.lastFocusedElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.panel.classList.add('active');
    this.panel.setAttribute('aria-hidden', 'false');
    document.addEventListener('keydown', this.handleGlobalKeydown);
    if (isMobileDevice()) {
      this.historyRegistered = true;
      overlayHistory.open('deep-dive', (origin) => this.hide(origin));
    }
    requestAnimationFrame(() => {
      if (this.panel.classList.contains('active')) this.closeButton.focus();
    });
    this.onStateChangeCallback?.({ visible: true, maximized: this.isMaximizedState });
    return true;
  }

  private close(): void {
    if (!this.panel.classList.contains('active')) return;
    this.panel.classList.remove('active');
    this.panel.setAttribute('aria-hidden', 'true');
    document.removeEventListener('keydown', this.handleGlobalKeydown);
    if (this.lastFocusedElement) {
      const inView = this.isElementVisibleForFocus(this.lastFocusedElement);
      // A map marker sits inside the clipped map container, which must never
      // scroll: scrolling it shifts the map overlays (#12062). If the saved
      // target is the map container itself or outside it, allow outer scrolling
      // so off-screen focus stays visible.
      const map = this.lastFocusedElement.parentElement?.closest<HTMLElement>('.map-container');
      // A marker's map can itself be scrolled off the page. Scroll the page to
      // the map (scrollIntoView moves the map's ancestors, not its content),
      // then focus the marker without scrolling.
      if (map && !this.isElementVisibleForFocus(map)) {
        map.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      this.lastFocusedElement.focus({ preventScroll: inView || Boolean(map) });
    }
  }

  private isElementVisibleForFocus(el: HTMLElement): boolean {
    const rect = el.getBoundingClientRect();
    let left = 0;
    let top = 0;
    let right = window.innerWidth;
    let bottom = window.innerHeight;
    for (
      let parent = el.parentElement;
      parent && parent !== document.body && parent !== document.documentElement;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      const overflow = `${style.overflow}${style.overflowX}${style.overflowY}`;
      if (/(auto|scroll|hidden|clip)/.test(overflow)) {
        const pr = parent.getBoundingClientRect();
        left = Math.max(left, pr.left);
        top = Math.max(top, pr.top);
        right = Math.min(right, pr.right);
        bottom = Math.min(bottom, pr.bottom);
      }
    }
    return rect.bottom > top && rect.top < bottom && rect.right > left && rect.left < right;
  }

  private getFocusableElements(): HTMLElement[] {
    const selectors = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
    return Array.from(this.panel.querySelectorAll<HTMLElement>(selectors))
      .filter((el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true' && el.offsetParent !== null);
  }

  private getOrCreatePanel(): HTMLElement {
    const existing = document.getElementById('country-deep-dive-panel');
    if (existing) return existing;

    const panel = this.el('aside', 'country-deep-dive');
    panel.id = 'country-deep-dive-panel';
    panel.setAttribute('aria-label', 'Country Intelligence');
    panel.setAttribute('aria-hidden', 'true');

    const shell = this.el('div', 'country-deep-dive-shell');
    const close = this.el('button', 'panel-close', '×') as HTMLButtonElement;
    close.id = 'deep-dive-close';
    close.setAttribute('aria-label', t('common.close'));

    const content = this.el('div', 'panel-content');
    content.id = 'deep-dive-content';
    shell.append(close, content);
    panel.append(shell);
    document.body.append(panel);
    return panel;
  }

  private sectionCard(id: BriefSectionId, title: string, helpText?: string): [HTMLElement, HTMLElement] {
    const card = this.el('section', 'cdp-card');
    card.id = `cdp-section-${id}`;
    card.dataset.briefSection = id;
    card.tabIndex = -1;
    const heading = this.el('h3', 'cdp-card-title', title);
    card.append(heading);
    if (helpText) {
      const tip = this.el('button', 'cdp-card-help', '?');
      const explanation = this.el('p', 'cdp-card-help-text cdp-measure-note', helpText);
      explanation.id = `${card.id}-help`;
      explanation.hidden = true;
      tip.setAttribute('title', helpText);
      tip.setAttribute('type', 'button');
      tip.setAttribute('aria-label', `About ${title}`);
      tip.setAttribute('aria-controls', explanation.id);
      tip.setAttribute('aria-describedby', explanation.id);
      tip.setAttribute('aria-expanded', 'false');
      tip.addEventListener('click', () => {
        explanation.hidden = !explanation.hidden;
        tip.setAttribute('aria-expanded', String(!explanation.hidden));
      });
      heading.append(tip);
      card.append(explanation);
    }
    const body = this.el('div', 'cdp-card-body');
    card.append(body);
    this.sections.push({ id, title, card, body });
    return [card, body];
  }

  private metric(label: string, value: string, chipClass: string): HTMLElement {
    const box = this.el('div', 'cdp-metric');
    box.append(
      this.el('span', 'cdp-metric-label', label),
      this.badge(value, `cdp-metric-value ${chipClass}`),
    );
    return box;
  }

  private makeLoading(text: string): HTMLElement {
    const wrap = this.el('div', 'cdp-loading-inline');
    wrap.append(
      this.el('div', 'cdp-loading-line'),
      this.el('div', 'cdp-loading-line cdp-loading-line-short'),
      this.el('span', 'cdp-loading-text', text),
    );
    return wrap;
  }

  private makeEmpty(text: string): HTMLElement {
    return this.el('div', 'cdp-empty', text);
  }

  private badge(text: string, className: string): HTMLElement {
    return this.el('span', className, text);
  }

  private formatBrief(text: string, sources: BriefSource[] = [], headlineCount = 0, evidence?: IntelBriefEvidence[]): string {
    return formatIntelBrief(
      text,
      sources.length > 0
        ? { sources }
        : headlineCount > 0
          ? { count: headlineCount, hrefPrefix: '#cdp-news-' }
          : undefined,
      this.currentName ?? undefined,
      evidence,
    );
  }

  private restoreActionFocus(trigger: HTMLButtonElement): void {
    const disclosure = trigger.closest<HTMLDetailsElement>('.cdp-more-actions');
    const target = disclosure && !disclosure.open ? disclosure.querySelector<HTMLElement>('summary') : trigger;
    target?.focus({ preventScroll: true });
  }

  private async openDecisionBrief(trigger: HTMLButtonElement, commodity = false): Promise<void> {
    const code = this.currentCode;
    const name = this.currentName;
    const signal = this.signal;
    if (!code || !name || this.outputClose || this.outputRequestSignal === signal) return;
    this.outputRequestSignal = signal;
    trigger.disabled = true;
    try {
      const [{ createDecisionBriefOutput, createCommodityBriefOutput }, { captureDecisionBrief, captureCommodityBrief }, { buildDecisionBrief, buildCommodityBrief, COMMODITY_BRIEF_OPTIONS }] = await Promise.all([
        import('./CountryBriefOutput'), import('@/services/decision-brief'), import('@/utils/decision-brief'),
      ]);
      if (signal.aborted || this.signal !== signal || this.currentCode !== code || !this.isVisible() || this.outputClose) return;
      const shell = this.content.querySelector<HTMLElement>('.cdp-shell')!;
      const scrollTop = this.content.scrollTop;
      const outputController = new AbortController();
      const outputSignal = AbortSignal.any([signal, outputController.signal]);
      const output = commodity ? createCommodityBriefOutput({ code, name }, outputSignal, COMMODITY_BRIEF_OPTIONS,
        async (selection, requestSignal) => buildCommodityBrief(selection, await captureCommodityBrief(selection, requestSignal, this.source)),
        () => this.outputClose?.()) : createDecisionBriefOutput({ code, name }, outputSignal,
        async (selection, requestSignal) => buildDecisionBrief(selection, await captureDecisionBrief(selection, requestSignal, this.source)),
        () => this.outputClose?.());
      this.outputClose = () => {
        outputController.abort();
        output.remove(); shell.hidden = false; this.outputClose = null;
        this.content.scrollTop = scrollTop; this.restoreActionFocus(trigger);
      };
      shell.hidden = true; this.content.append(output); this.content.scrollTop = 0;
      output.querySelector<HTMLButtonElement>('button')?.focus();
    } catch {
      showToast('Could not prepare the decision brief. Please retry.');
    } finally {
      if (this.outputRequestSignal === signal) this.outputRequestSignal = null;
      trigger.disabled = false;
    }
  }

  private async openOutput(kind: 'story' | 'report', trigger: HTMLButtonElement): Promise<void> {
    const code = this.currentCode;
    const signal = this.signal;
    if (!code || !this.currentName || this.outputClose || this.outputRequestSignal === signal) return;
    this.outputRequestSignal = signal;
    trigger.disabled = true;
    try {
      const { createCountryBriefOutput, freezeBriefContent } = await import('./CountryBriefOutput');
      if (signal.aborted || this.signal !== signal || this.currentCode !== code || !this.currentName || !this.isVisible() || this.outputClose) return;
      const sections: import('./CountryBriefOutput').BriefOutputSection[] = this.sections.map(section => ({
        id: section.id, title: section.title, topics: BRIEF_SECTIONS[section.id], state: briefSectionState(section), content: freezeBriefContent(section.card),
      }));
      for (const [id, title, selector] of [
        ['instability', 'Country Instability Index', '.cdp-score-card'],
        ['resilience-model', 'Resilience Score', '.resilience-widget'],
      ]) {
        const card = this.content.querySelector<HTMLElement>(selector!);
        if (card) sections.unshift({ id: id!, title: title!, topics: ['overview', 'resilience'],
          state: card.querySelector('.cdp-loading-inline, .resilience-widget__loading') ? 'loading' : card.querySelector('.cdp-empty') ? 'unavailable' : card.querySelector('.resilience-widget__locked') ? 'locked' : 'ready',
          content: freezeBriefContent(card) });
      }
      const assessment = this.el('div', 'cdp-story-assessment');
      assessment.append(this.el('p', '', this.currentBrief ? summarizeCountryBrief(this.currentBrief).replace(/\*\*/g, '') : 'Assessment is not available in this snapshot.'));
      const assessmentMeta = this.briefBody?.querySelector<HTMLElement>('.cdp-assessment-meta');
      if (assessmentMeta) assessment.append(freezeBriefContent(assessmentMeta));
      const assessmentBody = this.briefBody?.querySelector<HTMLElement>(':scope > .cdp-expanded-only') ?? this.briefBody;
      for (const sources of assessmentBody?.querySelectorAll<HTMLElement>('.cdp-brief-sources') ?? []) assessment.append(freezeBriefContent(sources));
      const factors = sections.find(section => section.id === 'factors')?.content.cloneNode(true) as HTMLElement | undefined;
      factors?.querySelector('.cdp-scorecard-evidence')?.remove();
      const headlines = this.el('div');
      for (const row of Array.from(this.newsBody?.querySelectorAll<HTMLElement>('.cdp-news-entry') ?? []).slice(0, 3)) headlines.append(freezeBriefContent(row));
      if (!headlines.childElementCount) headlines.append(this.makeEmpty('No headlines available in this snapshot.'));
      const snapshot: import('./CountryBriefOutput').BriefOutputSnapshot = {
        country: this.currentName, code, capturedAt: new Date().toISOString(), sections,
        story: [{ title: 'The assessment', content: assessment },
          ...(factors ? [{ title: 'Capacity across five factors', content: factors }] : []),
          { title: 'Top country headlines', content: headlines }],
      };
      const shell = this.content.querySelector<HTMLElement>('.cdp-shell')!;
      const scrollTop = this.content.scrollTop;
      const output = createCountryBriefOutput(snapshot, kind, () => this.outputClose?.(), this.downloadText, signal);
      this.outputClose = () => {
        output.remove();
        shell.hidden = false;
        this.outputClose = null;
        this.content.scrollTop = scrollTop;
        this.restoreActionFocus(trigger);
      };
      shell.hidden = true;
      this.content.append(output);
      this.content.scrollTop = 0;
      output.querySelector<HTMLButtonElement>('button')?.focus();
    } catch (error) {
      console.error('[CountryBrief] Output preview failed:', error);
      showToast('Could not prepare the preview. Please try again.');
    } finally {
      if (this.outputRequestSignal === signal) this.outputRequestSignal = null;
      trigger.disabled = false;
    }
  }

  private async exportEvidenceBundle(signal: AbortSignal): Promise<import('@/utils/country-text-download').CountryDownloadResult | undefined> {
    if (!this.currentCode || !this.currentName) return;
    const exportedAt = new Date().toISOString();
    const data: CountryEvidenceBundleInput = {
      country: this.currentName,
      code: this.currentCode,
      context: 'Country dossier',
      generatedAt: exportedAt,
      exportedAt,
    };

    if (this.currentScore) {
      data.score = this.currentScore.score;
      data.level = this.currentScore.level;
      data.trend = this.currentScore.trend;
      data.components = this.currentScore.components;
    }
    if (this.currentSignals) {
      data.signals = {
        criticalNews: this.currentSignals.criticalNews,
        protests: this.currentSignals.protests,
        militaryFlights: this.currentSignals.militaryFlights,
        militaryVessels: this.currentSignals.militaryVessels,
        militaryFlightsInCountry: this.currentSignals.militaryFlightsInCountry,
        militaryVesselsInCountry: this.currentSignals.militaryVesselsInCountry,
        outages: this.currentSignals.outages,
        aisDisruptions: this.currentSignals.aisDisruptions,
        satelliteFires: this.currentSignals.satelliteFires,
        radiationAnomalies: this.currentSignals.radiationAnomalies,
        temporalAnomalies: this.currentSignals.temporalAnomalies,
        globalTemporalAnomalies: this.currentSignals.globalTemporalAnomalies ?? null,
        cyberThreats: this.currentSignals.cyberThreats,
        earthquakes: this.currentSignals.earthquakes,
        displacementOutflow: this.currentSignals.displacementOutflow,
        climateStress: this.currentSignals.climateStress,
        conflictEvents: this.currentSignals.conflictEvents,
        activeStrikes: this.currentSignals.activeStrikes,
        orefSirens: this.currentSignals.orefSirens,
        orefHistory24h: this.currentSignals.orefHistory24h,
        aviationDisruptions: this.currentSignals.aviationDisruptions,
        travelAdvisories: this.currentSignals.travelAdvisories,
        travelAdvisoryMaxLevel: this.currentSignals.travelAdvisoryMaxLevel,
        gpsJammingHexes: this.currentSignals.gpsJammingHexes,
        thermalEscalations: this.currentSignals.thermalEscalations,
        sanctionsDesignations: this.currentSignals.sanctionsDesignations,
        sanctionsNewDesignations: this.currentSignals.sanctionsNewDesignations,
      };
    }
    if (this.currentBrief) data.brief = this.currentBrief;
    if (this.currentBriefGeneratedAt) data.briefGeneratedAt = new Date(this.currentBriefGeneratedAt).toISOString();
    if (this.currentBriefCached != null) data.briefCached = this.currentBriefCached;
    if (this.currentHeadlines.length > 0) {
      data.headlines = this.currentHeadlines.map((headline) => ({
        title: headline.title,
        source: itemAttribution(headline).publisher,
        link: headline.link,
        pubDate: headline.pubDate ? new Date(headline.pubDate).toISOString() : undefined,
      }));
    }
    data.signalCoverageNotes = this.signalCoverageNotes;
    return this.downloadText(countryEvidenceMarkdownArtifact(data), signal);
  }


  private trendArrow(trend: CountryScore['trend']): string {
    if (trend === 'rising') return '↑';
    if (trend === 'falling') return '↓';
    return '→';
  }

  private trendArrowFromDirection(trend: TrendDirection): string {
    if (trend === 'up') return '↑';
    if (trend === 'down') return '↓';
    return '→';
  }

  private toThreatLevel(level: string | undefined): ThreatLevel {
    if (level === 'critical' || level === 'high' || level === 'medium' || level === 'low' || level === 'info') {
      return level;
    }
    return 'low';
  }

  private toTimestamp(date: Date | string): number {
    const d = date instanceof Date ? date : new Date(date);
    return Number.isFinite(d.getTime()) ? d.getTime() : 0;
  }

  private shortDate(value: Date | string): string {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) return 'Unknown';
    return date.toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  private formatRelativeTime(value: Date | string): string {
    const ms = Date.now() - this.toTimestamp(value);
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return t('countryBrief.timeAgo.m', { count: 1 });
    if (mins < 60) return t('countryBrief.timeAgo.m', { count: mins });
    const hours = Math.floor(mins / 60);
    if (hours < 24) return t('countryBrief.timeAgo.h', { count: hours });
    const days = Math.floor(hours / 24);
    return t('countryBrief.timeAgo.d', { count: days });
  }

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    if (tag === 'th') {
      (node as HTMLTableCellElement).scope = 'col';
    }
    return node;
  }

  public static toFlagEmoji(code: string): string {
    return toFlagEmoji(code, '🌍');
  }
}
