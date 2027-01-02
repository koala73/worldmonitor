import type { AppContext, AppModule } from '@/app/app-context';
import {
  searchMatchIdentity,
  type SearchMatch,
  type SearchResult,
} from '@/components/search-types';
import { normalizeSearchText } from '@/components/search-engine';
import type { NewsItem, MapLayers, MilitaryBase, MilitaryFlight } from '@/types';
import type { Command } from '@/config/commands';
import { SearchModal } from '@/components/SearchModal';
import type { CIIPanel } from '@/components/CIIPanel';
import {
  SITE_VARIANT,
  ALL_PANELS,
  FREE_MAX_PANELS,
  countFreePanelCapUsage,
  getEffectivePanelConfig,
  isFreePanelCapCounted,
  isPanelEntitled,
} from '@/config';
import {
  getAllowedLayerKeys,
  isLayerCommandAllowed,
  isLayerExecutable,
  isLayerEntitled,
} from '@/config/map-layer-definitions';
import type { MapVariant, RendererKind } from '@/config/map-layer-definitions';
import { LAYER_PRESETS, LAYER_KEY_MAP } from '@/config/commands';
import { CURATED_COUNTRIES } from '@/config/countries';
import { MARKET_SYMBOLS, COMMODITIES, CRYPTO_MAP } from '@/config/markets';
import { TIER1_COUNTRIES } from '@/services/country-instability';
import { getCachedCountryScores } from '@/services/cached-risk-scores';
import { getCountryBbox } from '@/services/country-geometry';
import { INTEL_HOTSPOTS, CONFLICT_ZONES } from '@/config/geo';
import { getCachedMilitaryBases, preloadMilitaryBases } from '@/services/military-base-config';
import { UNDERSEA_CABLES, NUCLEAR_FACILITIES } from '@/config/geo-map';
import { PIPELINES } from '@/config/pipelines';
import { AI_DATA_CENTERS } from '@/config/ai-datacenters';
import { GAMMA_IRRADIATORS } from '@/config/irradiators';
import { TECH_COMPANIES } from '@/config/tech-companies';
import { AI_RESEARCH_LABS } from '@/config/ai-research-labs';
import { STARTUP_ECOSYSTEMS } from '@/config/startup-ecosystems';
import { TECH_HQS, ACCELERATORS } from '@/config/tech-geo';
import { STOCK_EXCHANGES, FINANCIAL_CENTERS, CENTRAL_BANKS, COMMODITY_HUBS } from '@/config/finance-geo';
import { trackSearchResultSelected, trackCountrySelected } from '@/services/analytics';
import { getCurrentLanguage, getLocale, t } from '@/services/i18n';
import { formatTime, saveToStorage, setTheme } from '@/utils';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';
import { itemAttribution } from '@/components/news/source-provenance';
import { timeRangeCutoff } from '@/utils/time-range';
import { withTimeout } from '@/utils/with-timeout';
import { effectivePubDateMs } from '@/services/feed-date';
import { CountryIntelManager } from '@/app/country-intel';
import type { PositionSample } from '@/services/aviation';
import { fetchAircraftPositions } from '@/services/aviation';
import { subscribeWidgetAccess } from '@/services/widget-store';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { hasPremiumAccess } from '@/services/panel-gating';
import { onEntitlementChange } from '@/services/entitlements';
import { subscribeRuntimeConfig } from '@/services/runtime-config';
import {
  runWithAgentAnalyticsSuppressed,
  suppressNextAgentPanelView,
} from '@/services/agent-analytics-privacy';
import { SearchSelectionDispatcher } from '@/app/search-selection-dispatcher';
import { HeadlineHistorySearch } from '@/app/headline-history-search';
import { resetHeadlineHistoryAccess, searchHeadlineHistory } from '@/services/headline-history';
import { isOpenableExternalUrl, openExternalUrl } from '@/services/external-navigation';
import { headlineTitleKey } from '@/shared/headline-title-key';
import { attachSentAlertSearch, openSentAlertLink } from '@/app/search-alert-wiring';
import { WebMcpSearchController } from '@/app/webmcp-search-controller';
import type {
  DashboardSearchOpenResult,
  DashboardSearchResponse,
  DashboardSearchScope,
} from '@/services/webmcp';
const FLIGHT_SEARCH_SOURCE_TTL_MS = 2 * 60 * 1000;

interface FlightSearchItem {
  id: string;
  title: string;
  subtitle: string;
  data: {
    kind: 'adsb' | 'military';
    lat: number;
    lon: number;
    layer: 'flights' | 'military';
  };
  expiresAt: number;
}

const LAYER_PRESET_PRIMARY_LAYERS: Record<string, (keyof MapLayers)[]> = {
  military: ['bases', 'flights', 'military'],
  finance: ['stockExchanges', 'financialCenters', 'centralBanks', 'commodityHubs', 'economic'],
  infra: ['cables', 'pipelines', 'datacenters', 'spaceports', 'minerals'],
  intel: ['conflicts', 'hotspots', 'protests', 'ucdpEvents', 'displacement'],
  minimal: ['conflicts', 'hotspots'],
};

export interface SearchManagerCallbacks {
  openCountryBriefByCode: (
    code: string,
    country: string,
    options?: { trackDetailedAnalytics?: boolean; signal?: AbortSignal },
  ) => boolean | Promise<boolean>;
  /** Enables a currently-disabled panel (CMD+K "Add"). Returns false if blocked (unknown / free-tier cap). */
  enablePanel: (panelId: string, options?: { trackDetailedAnalytics?: boolean }) => boolean;
}

export class SearchManager implements AppModule {
  private static readonly SEARCH_INDEX_READY_TIMEOUT_MS = 2_000;

  private static flightObservationTime(
    value: unknown,
    fallback: number,
    now: number,
  ): number {
    const parsed = value instanceof Date
      ? value.getTime()
      : typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Date.parse(value)
          : Number.NaN;
    const timestamp = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    // A bad upstream clock must not turn a live-position result into a
    // capability with an arbitrarily long lifetime.
    return Math.min(timestamp, now);
  }

  private static buildFlightSearchItems(
    adsb: PositionSample[],
    military: MilitaryFlight[],
    adsbUpdatedAt: number,
    now: number,
  ): FlightSearchItem[] {
    const safeAdsbUpdatedAt = SearchManager.flightObservationTime(adsbUpdatedAt, now, now);
    return [
      ...adsb.map((position) => {
        const fl = Number.isFinite(position.altitudeFt)
          ? Math.round(position.altitudeFt / 100)
          : null;
        const kts = Number.isFinite(position.groundSpeedKts)
          ? Math.round(position.groundSpeedKts)
          : null;
        const observedAt = SearchManager.flightObservationTime(
          position.observedAt,
          safeAdsbUpdatedAt,
          now,
        );
        return {
          id: position.icao24,
          title: (position.callsign || position.icao24).trim().toUpperCase(),
          subtitle: position.onGround
            ? t('modals.search.flightOnGround')
            : fl !== null && kts !== null
              ? t('modals.search.flightAirborne', { fl: String(fl), kts: String(kts) })
              : fl !== null
                ? `FL${fl}`
                : t('modals.search.flightOnGround'),
          data: {
            kind: 'adsb' as const,
            lat: position.lat,
            lon: position.lon,
            layer: 'flights' as const,
          },
          expiresAt: observedAt + FLIGHT_SEARCH_SOURCE_TTL_MS,
        };
      }),
      ...military.map((flight) => {
        const fl = Number.isFinite(flight.altitude)
          ? Math.round(flight.altitude / 100)
          : null;
        // Military data is read from intelligenceCache when an independent
        // ADS-B viewport callback fires. Never use that callback's timestamp as
        // military freshness: doing so renewed a stalled military feed forever.
        const observedAt = SearchManager.flightObservationTime(flight.lastSeen, 0, now);
        return {
          id: flight.hexCode,
          title: (flight.callsign || flight.hexCode).trim().toUpperCase(),
          subtitle: flight.onGround
            ? t('modals.search.flightMilitaryOnGround', { type: flight.aircraftType })
            : fl !== null
              ? t('modals.search.flightMilitary', {
                  type: flight.aircraftType,
                  fl: String(fl),
                })
              : t('modals.search.flightMilitaryOnGround', { type: flight.aircraftType }),
          data: {
            kind: 'military' as const,
            lat: flight.lat,
            lon: flight.lon,
            layer: 'military' as const,
          },
          expiresAt: observedAt + FLIGHT_SEARCH_SOURCE_TTL_MS,
        };
      }),
    ].filter((item) => item.expiresAt > now);
  }

  private ctx: AppContext;
  private callbacks: SearchManagerCallbacks;
  private readonly searchSelection: SearchSelectionDispatcher;
  private readonly webMcpSearch: WebMcpSearchController;
  private readonly headlineHistory: HeadlineHistorySearch;
  /**
   * The loaded-news source by title (headlineTitleKey form): the lowercased
   * text the modal matches a query against, title and publisher.
   */
  private loadedNewsSearchText = new Map<string, string[]>();
  /** The same text by article link: a server headline can carry another title for a loaded article. */
  private loadedNewsSearchTextByLink = new Map<string, string[]>();
  private destroyed = false;
  private flightSourceExpiresAt = 0;
  private flightSearchItems: FlightSearchItem[] = [];
  private latestAdsb: PositionSample[] = [];
  private latestMilitary: MilitaryFlight[] = [];
  private latestAdsbUpdatedAt = 0;
  private liveFlightOverlay: Array<{ position: PositionSample; expiresAt: number }> = [];
  private liveFlightLookupGeneration = 0;
  private acceptLateBaseHydration = true;
  private searchIndexReady: Promise<void> = Promise.resolve();
  private detachSentAlertSearch: (() => void) | null = null;

  constructor(ctx: AppContext, callbacks: SearchManagerCallbacks) {
    this.ctx = ctx;
    this.callbacks = callbacks;
    this.searchSelection = new SearchSelectionDispatcher({
      ctx,
      getVariant: () => SITE_VARIANT,
      hasPremiumAccess: () => hasPremiumAccess(getAuthState()),
      openCountryBriefByCode: (...args) => this.callbacks.openCountryBriefByCode(...args),
      enablePanel: (...args) => this.callbacks.enablePanel(...args),
      trackSearchResultSelected,
      trackCountrySelected,
      runWithAgentAnalyticsSuppressed,
      suppressNextAgentPanelView,
      resolveExecutableNewsPanel: (link) => this.resolveExecutableNewsPanel(link),
      openArticle: (url) => {
        if (!isOpenableExternalUrl(url)) return false;
        // Never trade the dashboard for the article if the new tab is blocked.
        void openExternalUrl(url, null, { sameTabFallback: false });
        return true;
      },
      saveToStorage,
      setTheme,
      openExternalLink: (url) => openSentAlertLink(url),
      // Must stay wrapped, not passed bare: the dispatcher invokes these as
      // `this.bindings.setTimeout(...)` / `this.bindings.clearTimeout(...)`,
      // a method call. The native functions require the receiver to be the
      // global object, so handing over the bare reference makes that call
      // throw `TypeError: Illegal invocation` (WORLDMONITOR-ZT). Wrapping
      // keeps the invocation unqualified, matching every other binding here.
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (timer) => clearTimeout(timer),
    });
    this.headlineHistory = new HeadlineHistorySearch({
      // Plan, edition and language are read per request, so a sign-in or a
      // language switch mid-session asks the right route the next time.
      fetchHeadlines: (query, signal, onLimited) => searchHeadlineHistory(query, {
        onLimited,
        variant: SITE_VARIANT || 'full',
        lang: getCurrentLanguage(),
        premium: hasPremiumAccess(getAuthState()),
        signal,
      }),
      publish: (items, refresh) => {
        if (this.destroyed) return;
        this.ctx.searchModal?.registerSource('headline', items, { updateVisibleMetrics: false });
        if (refresh) this.ctx.searchModal?.refreshResultsInBackground();
      },
      isLoadedMatch: (titleKey, query, link) => {
        const normalizedQuery = normalizeSearchText(query);
        if (this.loadedNewsSearchText.get(titleKey)?.some((text) => text.includes(normalizedQuery))) {
          return true;
        }
        return Boolean(link && this.loadedNewsSearchTextByLink.get(link)?.some((text) => text.includes(normalizedQuery)));
      },
      isOpenable: isOpenableExternalUrl,
      formatAge: formatTime,
      setPending: (pending) => {
        if (!this.destroyed) this.ctx.searchModal?.setResultsPending(pending);
      },
      setCoverage: coverage => {
        if (!this.destroyed) this.ctx.searchModal?.setHistoryCoverage?.(coverage);
      },
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (timer) => clearTimeout(timer),
      now: () => Date.now(),
    });
    this.webMcpSearch = new WebMcpSearchController({
      waitForIndexReady: () => this.waitForSearchIndexReady(),
      isDestroyed: () => this.destroyed,
      refreshIndex: () => this.updateSearchIndex({ updateVisibleMetrics: false }),
      getModal: () => this.ctx.searchModal,
      hasPremiumAccess: () => hasPremiumAccess(getAuthState()),
      fetchLiveFlight: async (callsign, signal) => {
        const generation = this.liveFlightLookupGeneration;
        const completed = await SearchManager.waitWithTimeout(
          this.fetchAndPublishLiveFlight(callsign, generation, signal),
          SearchManager.SEARCH_INDEX_READY_TIMEOUT_MS,
          'live-flight-search',
        );
        signal?.throwIfAborted();
        if (!completed) this.liveFlightLookupGeneration += 1;
      },
      cancelPendingSelection: () => this.searchSelection.cancelPendingProgrammaticSelection(),
      getAuthContext: () => {
        const auth = getAuthState();
        return `${auth.user ? 'signed-in' : 'anonymous'}:${auth.isPending ? 'pending' : 'settled'}:${hasPremiumAccess(auth) ? 'premium' : 'free'}`;
      },
      getVariant: () => SITE_VARIANT,
      isMatchExecutable: (match) => this.isSearchMatchExecutable(match),
      isPanelCurrentlyEnabled: (panelId) => this.ctx.panelSettings[panelId]?.enabled === true,
      selectMatch: (match, signal) => this.searchSelection.selectProgrammaticMatch(
        match,
        () => this.resolveProgrammaticMatchForCommit(match),
        signal,
      ),
      subscribeAuth: subscribeAuthState,
      subscribeEntitlement: onEntitlementChange,
      subscribeRuntimeConfig,
      subscribeWidgetAccess,
      onPremiumAccessChanged: (premium, premiumRestored) => {
        // The headline window is 24 hours or 7 days by plan: drop answers
        // fetched under the other one, and ask the 7-day route again.
        resetHeadlineHistoryAccess();
        this.headlineHistory.reset();
        if (!premium) {
          this.flightSearchItems = [];
          this.flightSourceExpiresAt = 0;
          this.liveFlightOverlay = [];
          this.ctx.searchModal?.registerSource('flight', []);
        } else if (premiumRestored) {
          this.updateFlightSource(
            this.latestAdsb,
            this.latestMilitary,
            this.latestAdsbUpdatedAt,
          );
          this.ctx.searchModal?.refreshSearch();
        }
      },
    });
  }

  init(): void {
    this.destroyed = false;
    this.observeSecurityContext();
    this.setupSearchModal();
  }

  public whenSearchIndexReady(): Promise<void> {
    return this.searchIndexReady;
  }

  /** Supersedes only an agent-driven result presentation; palette work remains intact. */
  public cancelPendingProgrammaticSelection(): void {
    this.webMcpSearch.cancelPendingOpen();
  }

  destroy(): void {
    this.destroyed = true;
    this.liveFlightLookupGeneration += 1;
    this.acceptLateBaseHydration = false;
    this.ctx.searchModal?.cancelPendingWork();
    this.detachSentAlertSearch?.();
    this.detachSentAlertSearch = null;
    this.webMcpSearch.destroy();
    this.searchSelection.destroy();
    this.headlineHistory.reset();
    this.flightSearchItems = [];
    this.flightSourceExpiresAt = 0;
    this.liveFlightOverlay = [];
    this.latestAdsb = [];
    this.latestMilitary = [];
    this.latestAdsbUpdatedAt = 0;
  }

  private setupSearchModal(): void {
    const searchOptions = SITE_VARIANT === 'tech'
      ? { placeholder: t('modals.search.placeholderTech') }
      : SITE_VARIANT === 'happy'
        ? { placeholder: 'Search or type a command...' }
        : SITE_VARIANT === 'finance'
          ? { placeholder: t('modals.search.placeholderFinance') }
          : { placeholder: t('modals.search.placeholder') };
    this.ctx.searchModal = new SearchModal(this.ctx.container, searchOptions);

    if (SITE_VARIANT === 'happy') {
      // Happy variant: no geopolitical/military/infrastructure sources
    } else if (SITE_VARIANT === 'tech') {
      this.ctx.searchModal.registerSource('techcompany', TECH_COMPANIES.map(c => ({
        id: c.id,
        title: c.name,
        subtitle: `${c.sector} ${c.city} ${c.keyProducts?.join(' ') || ''}`.trim(),
        data: c,
      })));

      this.ctx.searchModal.registerSource('ailab', AI_RESEARCH_LABS.map(l => ({
        id: l.id,
        title: l.name,
        subtitle: `${l.type} ${l.city} ${l.focusAreas?.join(' ') || ''}`.trim(),
        data: l,
      })));

      this.ctx.searchModal.registerSource('startup', STARTUP_ECOSYSTEMS.map(s => ({
        id: s.id,
        title: s.name,
        subtitle: `${s.ecosystemTier} ${s.topSectors?.join(' ') || ''} ${s.notableStartups?.join(' ') || ''}`.trim(),
        data: s,
      })));

      this.ctx.searchModal.registerSource('datacenter', AI_DATA_CENTERS.map(d => ({
        id: d.id,
        title: d.name,
        subtitle: `${d.owner} ${d.chipType || ''}`.trim(),
        data: d,
      })));

      this.ctx.searchModal.registerSource('cable', UNDERSEA_CABLES.map(c => ({
        id: c.id,
        title: c.name,
        subtitle: c.major ? 'Major internet backbone' : 'Undersea cable',
        data: c,
      })));

      this.ctx.searchModal.registerSource('techhq', TECH_HQS.map(h => ({
        id: h.id,
        title: h.company,
        subtitle: `${h.type === 'faang' ? 'Big Tech' : h.type === 'unicorn' ? 'Unicorn' : 'Public'} • ${h.city}, ${h.country}`,
        data: h,
      })));

      this.ctx.searchModal.registerSource('accelerator', ACCELERATORS.map(a => ({
        id: a.id,
        title: a.name,
        subtitle: `${a.type} • ${a.city}, ${a.country}${a.notable ? ` • ${a.notable.slice(0, 2).join(', ')}` : ''}`,
        data: a,
      })));
    } else {
      this.ctx.searchModal.registerSource('hotspot', INTEL_HOTSPOTS.map(h => ({
        id: h.id,
        title: h.name,
        subtitle: h.subtext || 'Intelligence hotspot',
        searchText: `${h.keywords?.join(' ') || ''} ${h.description || ''}`.trim(),
        data: h,
      })));

      this.ctx.searchModal.registerSource('conflict', CONFLICT_ZONES.map(c => ({
        id: c.id,
        title: c.name,
        subtitle: c.parties?.join(' ') || 'Conflict zone',
        searchText: `${c.keywords?.join(' ') || ''} ${c.description || ''}`.trim(),
        data: c,
      })));

      if (getAllowedLayerKeys((SITE_VARIANT || 'full') as MapVariant).has('bases')) {
        this.searchIndexReady = this.registerBaseSearchSource();
      }

      this.ctx.searchModal.registerSource('pipeline', PIPELINES.map(p => ({
        id: p.id,
        title: p.name,
        subtitle: `${p.type} ${p.operator || ''} ${p.countries?.join(' ') || ''}`.trim(),
        data: p,
      })));

      this.ctx.searchModal.registerSource('cable', UNDERSEA_CABLES.map(c => ({
        id: c.id,
        title: c.name,
        subtitle: c.major ? 'Major cable' : '',
        data: c,
      })));

      this.ctx.searchModal.registerSource('datacenter', AI_DATA_CENTERS.map(d => ({
        id: d.id,
        title: d.name,
        subtitle: `${d.owner} ${d.chipType || ''}`.trim(),
        data: d,
      })));

      this.ctx.searchModal.registerSource('nuclear', NUCLEAR_FACILITIES.map(n => ({
        id: n.id,
        title: n.name,
        subtitle: `${n.type} ${n.operator || ''}`.trim(),
        data: n,
      })));

      this.ctx.searchModal.registerSource('irradiator', GAMMA_IRRADIATORS.map(g => ({
        id: g.id,
        title: `${g.city}, ${g.country}`,
        subtitle: g.organization || '',
        data: g,
      })));
    }

    if (SITE_VARIANT === 'finance') {
      this.ctx.searchModal.registerSource('exchange', STOCK_EXCHANGES.map(e => ({
        id: e.id,
        title: `${e.shortName} - ${e.name}`,
        subtitle: `${e.tier} • ${e.city}, ${e.country}${e.marketCap ? ` • $${e.marketCap}T` : ''}`,
        data: e,
      })));

      this.ctx.searchModal.registerSource('financialcenter', FINANCIAL_CENTERS.map(f => ({
        id: f.id,
        title: f.name,
        subtitle: `${f.type} financial center${f.gfciRank ? ` • GFCI #${f.gfciRank}` : ''}${f.specialties ? ` • ${f.specialties.slice(0, 3).join(', ')}` : ''}`,
        data: f,
      })));

      this.ctx.searchModal.registerSource('centralbank', CENTRAL_BANKS.map(b => ({
        id: b.id,
        title: `${b.shortName} - ${b.name}`,
        subtitle: `${b.type}${b.currency ? ` • ${b.currency}` : ''} • ${b.city}, ${b.country}`,
        data: b,
      })));

    }

    if (getAllowedLayerKeys((SITE_VARIANT || 'full') as MapVariant).has('commodityHubs')) {
      this.ctx.searchModal.registerSource('commodityhub', COMMODITY_HUBS.map(h => ({
        id: h.id,
        title: h.name,
        subtitle: `${h.type} • ${h.city}, ${h.country}${h.commodities ? ` • ${h.commodities.slice(0, 3).join(', ')}` : ''}`,
        data: h,
      })));
    }

    this.ctx.searchModal.registerSource('country', this.buildCountrySearchItems());
    if (this.ctx.panelSettings.markets) {
      this.ctx.searchModal.registerSource('market', this.buildMarketSearchItems());
    }

    this.syncPanelSearchIndex();
    // Filter CMD+K layer commands by (a) variant-allowed, (b) renderer-kind
    // compatibility (a deck-only layer can't run on the SVG fallback or the
    // globe), (c) premium entitlement for locked layers. Without (a)–(b), layer
    // commands surface where they'd silently fail the variant/renderer guard
    // (e.g. `layer:storageFacilities` on tech/finance/commodity/happy, or globe
    // / SVG-mobile). Without (c), free users could enable locked layers like
    // resilienceScore, leaving a checked+disabled checkbox (#6045).
    // Currently-on locked layers stay visible so free users can turn them off
    // if stuck state survived from an older session.
    this.ctx.searchModal.setLayerExecutableFn((layerKey) => {
      const key = (LAYER_KEY_MAP[layerKey] || layerKey) as keyof MapLayers;
      if (!(key in this.ctx.mapLayers)) return false;
      const variantAllowed = getAllowedLayerKeys((SITE_VARIANT || 'full') as MapVariant);
      if (!variantAllowed.has(key)) return false;
      const kind = this.ctx.map?.isGlobeMode?.()
        ? 'globe'
        : (this.ctx.map?.isDeckGLActive?.() ? 'deck' : 'svg');
      return isLayerCommandAllowed(
        key,
        this.ctx.mapLayers[key],
        kind,
        hasPremiumAccess(getAuthState()),
      );
    });
    this.ctx.searchModal.setCommandVisibleFn((command) => this.isModalCommandVisible(command));
    this.ctx.searchModal.setResultVisibleFn((result) => this.isSearchResultVisible(result));
    this.ctx.searchModal.setOnHumanInteraction(() => this.cancelPendingProgrammaticSelection());
    this.ctx.searchModal.setOnSelect((result) => this.searchSelection.handleSearchResult(result));
    this.ctx.searchModal.setOnCommand((cmd) => this.searchSelection.handleCommand(cmd));
    // Always wire flight search; check pro status reactively inside the callback
    // so mid-session sign-ins get the feature without a page reload.
    this.ctx.searchModal.setOnFlightSearch((callsign) => {
      this.handleLiveFlightSearch(callsign);
    });
    this.ctx.searchModal.setOnQueryChange((rawInput) => {
      this.headlineHistory.onQueryChange(rawInput);
    });
    // "Alerts sent to you": fetched when the palette opens, not here, so
    // building the index never waits on an account-private request.
    this.detachSentAlertSearch?.();
    this.detachSentAlertSearch = attachSentAlertSearch(this.ctx.searchModal);

  }

  private handleLiveFlightSearch(callsign: string): void {
    if (!hasPremiumAccess(getAuthState())) return;
    void this.fetchAndPublishLiveFlight(callsign)
      .then(() => {
        if (!this.destroyed) this.ctx.searchModal?.refreshSearch();
      })
      .catch(() => {
        // Callsign lookup is optional enrichment. Keep the current viewport
        // ADS-B and military index intact when that single request fails.
      });
  }

  private static adsbIdentities(position: PositionSample): string[] {
    return [position.icao24, position.callsign]
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
  }

  private mergeLiveAdsb(
    current: PositionSample[],
    live: PositionSample[],
  ): PositionSample[] {
    const liveIdentities = new Set(live.flatMap(SearchManager.adsbIdentities));
    return [
      ...current.filter((position) => (
        !SearchManager.adsbIdentities(position).some((id) => liveIdentities.has(id))
      )),
      ...live,
    ];
  }

  private async fetchAndPublishLiveFlight(
    callsign: string,
    generation = this.liveFlightLookupGeneration,
    signal?: AbortSignal,
  ): Promise<void> {
    const positions = await fetchAircraftPositions({ callsign }, signal);
    signal?.throwIfAborted();
    if (this.destroyed || generation !== this.liveFlightLookupGeneration) return;
    // Deduplicate by callsign: keep the most recently observed entry per callsign.
    const seen = new Map<string, PositionSample>();
    for (const p of positions) {
      const key = (p.callsign || p.icao24).trim().toUpperCase();
      const existing = seen.get(key);
      if (!existing || p.observedAt > existing.observedAt) {
        seen.set(key, p);
      }
    }
    const now = Date.now();
    this.rememberLiveFlightLookup([...seen.values()], now);
    this.updateFlightSource(this.latestAdsb, this.latestMilitary, now);
  }

  private rememberLiveFlightLookup(positions: PositionSample[], now: number): void {
    const incomingIdentities = new Set(positions.flatMap(SearchManager.adsbIdentities));
    this.liveFlightOverlay = this.liveFlightOverlay.filter((entry) => (
      entry.expiresAt > now
      && !SearchManager.adsbIdentities(entry.position).some((id) => incomingIdentities.has(id))
    ));
    for (const position of positions) {
      const expiresAt = SearchManager.flightObservationTime(position.observedAt, now, now)
        + FLIGHT_SEARCH_SOURCE_TTL_MS;
      if (expiresAt > now) this.liveFlightOverlay.push({ position, expiresAt });
    }
  }

  private pruneLiveFlightOverlay(now: number): PositionSample[] {
    this.liveFlightOverlay = this.liveFlightOverlay.filter((entry) => entry.expiresAt > now);
    return this.liveFlightOverlay.map((entry) => entry.position);
  }

  private async registerBaseSearchSource(): Promise<void> {
    const register = (bases: MilitaryBase[]) => {
      if (this.destroyed || !this.acceptLateBaseHydration) return;
      this.ctx.searchModal?.registerSource('base', bases.map(b => ({
        id: b.id,
        title: b.name,
        subtitle: `${b.type} ${b.description || ''}`.trim(),
        data: b,
      })));
    };

    const cached = getCachedMilitaryBases();
    if (cached.length > 0) {
      register(cached);
      return;
    }
    const hydration = Promise.resolve()
      .then(() => preloadMilitaryBases())
      .then(register);
    const completed = await SearchManager.waitWithTimeout(
      hydration,
      SearchManager.SEARCH_INDEX_READY_TIMEOUT_MS,
      'military-base-search-hydration',
    );
    if (!completed) this.acceptLateBaseHydration = false;
  }

  private static async waitWithTimeout(
    promise: Promise<unknown>,
    timeoutMs: number,
    label: string,
  ): Promise<boolean> {
    try {
      await withTimeout(promise, timeoutMs, label);
      return true;
    } catch {
      // Optional search enrichment must not block the dashboard search path.
      return false;
    }
  }

  private async waitForSearchIndexReady(): Promise<void> {
    await SearchManager.waitWithTimeout(
      this.searchIndexReady,
      SearchManager.SEARCH_INDEX_READY_TIMEOUT_MS,
      'search-index-ready',
    );
  }

  public async searchDashboard(
    query: string,
    scope: DashboardSearchScope,
    limit: number,
    signal?: AbortSignal,
  ): Promise<DashboardSearchResponse> {
    return this.webMcpSearch.search(query, scope, limit, signal);
  }

  public async openSearchResult(
    resultKey: string,
    waitForMapReady?: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<DashboardSearchOpenResult> {
    return this.webMcpSearch.open(resultKey, waitForMapReady, signal);
  }

  private observeSecurityContext(): void {
    this.webMcpSearch.observeSecurityContext();
  }

  private isSearchMatchExecutable(match: SearchMatch): boolean {
    if (match.kind === 'command') return this.isCommandExecutable(match.command);
    return this.isSearchResultExecutable(match.result);
  }

  private resolveProgrammaticMatchForCommit(match: SearchMatch): SearchMatch | undefined {
    const liveMatch = this.ctx.searchModal?.resolveMatchByIdentity(searchMatchIdentity(match));
    if (!liveMatch) return undefined;
    if (liveMatch.kind === 'command') {
      return this.isCommandExecutable(liveMatch.command, true) ? liveMatch : undefined;
    }
    return this.isSearchResultExecutable(liveMatch.result) ? liveMatch : undefined;
  }

  /** Human CMD+K keeps its complete command deck; agent issuance is narrower. */
  private isModalCommandVisible(command: Command): boolean {
    const [category = '', action = ''] = command.id.split(':', 2);
    if (category === 'panel') {
      const panelId = action.split('@')[0];
      if (!panelId) return false;
      const effective = ALL_PANELS[panelId]
        ? getEffectivePanelConfig(panelId, SITE_VARIANT)
        : undefined;
      return !!effective && isPanelEntitled(
        panelId,
        effective,
        hasPremiumAccess(getAuthState()),
      );
    }
    if (category === 'layer') return this.isLayerCommandExecutable(action);
    if (category === 'layers') return this.hasVisibleLayerPreset(action);
    if (category === 'view' && action === 'resilience') {
      return this.isLayerCommandExecutable('resilienceScore');
    }
    if (category === 'country-map') return getCountryBbox(action) !== null;
    return ['nav', 'country', 'time', 'view', 'orbital'].includes(category);
  }

  private isCommandExecutable(
    command: Command,
    allowPendingPanelTarget = false,
  ): boolean {
    const [category, action = ''] = command.id.split(':', 2);
    switch (category) {
      case 'panel': {
        const panelId = action.split('@')[0];
        if (!panelId) return false;
        const config = this.ctx.panelSettings[panelId];
        if (!config) return false;
        const effective = ALL_PANELS[panelId]
          ? getEffectivePanelConfig(panelId, SITE_VARIANT)
          : undefined;
        const premium = hasPremiumAccess(getAuthState());
        if (!effective || !isPanelEntitled(panelId, effective, premium)) return false;
        if (config.enabled) {
          return allowPendingPanelTarget || this.hasLivePanelTarget(panelId);
        }
        if (premium) return true;
        return !isFreePanelCapCounted(panelId, effective)
          || countFreePanelCapUsage(this.ctx.panelSettings) < FREE_MAX_PANELS;
      }
      case 'layer':
        return this.isLayerCommandExecutable(action);
      case 'layers':
        return this.hasExecutableLayerPreset(action);
      case 'nav':
      case 'country':
        return true;
      case 'time':
        return !(this.ctx.map?.isGlobeMode?.() ?? false);
      case 'country-map':
        return getCountryBbox(action) !== null;
      case 'view':
        if (action === 'resilience') return this.isLayerCommandExecutable('resilienceScore');
        // Settings/route-explorer emit their own content-bearing or account-
        // tier analytics, refresh tears down the capability response, and
        // fullscreen requires a transient user activation WebMCP cannot grant.
        // Keep those visible in CMD+K but out of agent-issued descriptors.
        return ['dark', 'light'].includes(action);
      default:
        return false;
    }
  }

  private hasLivePanelTarget(panelId: string): boolean {
    const panel = this.ctx.panels[panelId];
    if (panel?.getElement().isConnected) return true;
    // Deferred shells are live navigation targets: scrolling them into the
    // IntersectionObserver margin is what mounts the real panel in place.
    return [...document.querySelectorAll<HTMLElement>('[data-panel]')]
      .some((element) => element.dataset.panel === panelId);
  }

  private hasDeferredPanelTarget(panelId: string): boolean {
    if (typeof document === 'undefined') return false;
    return [...document.querySelectorAll<HTMLElement>('[data-panel][data-deferred-panel]')]
      .some((element) => element.dataset.panel === panelId);
  }

  private isNewsItemInCurrentTimeRange(item: NewsItem): boolean {
    const range = this.ctx.currentTimeRange;
    if (!range || range === 'all') return true;
    const cutoff = timeRangeCutoff(range);
    return cutoff === null || effectivePubDateMs(item) >= cutoff;
  }

  private resolveExecutableNewsPanel(
    link: string,
  ): [string, AppContext['newsPanels'][string] | null] | null {
    const categoryMap = this.ctx.newsCategoryPanelKeys;
    for (const [categoryKey, panel] of Object.entries(this.ctx.newsPanels)) {
      const panelId = categoryMap?.get(categoryKey) ?? categoryKey;
      if (
        this.ctx.panelSettings[panelId]?.enabled === true
        && this.hasLivePanelTarget(panelId)
        && panel.hasNewsItem(link)
      ) {
        return [panelId, panel];
      }
    }
    for (const [categoryKey, items] of Object.entries(this.ctx.newsByCategory ?? {})) {
      if (this.ctx.newsPanels[categoryKey]) continue;
      if (!Array.isArray(items)) continue;
      const matchingItem = items.find((item) => item.link === link && this.isNewsItemInCurrentTimeRange(item));
      if (!matchingItem) continue;
      const panelId = categoryMap ? categoryMap.get(categoryKey) : categoryKey;
      if (!panelId) continue;
      if (
        this.ctx.panelSettings[panelId]?.enabled === true
        && this.hasDeferredPanelTarget(panelId)
      ) {
        return [panelId, null];
      }
    }
    return null;
  }

  private isLayerCommandExecutable(layerKey: string): boolean {
    const key = (LAYER_KEY_MAP[layerKey] || layerKey) as keyof MapLayers;
    if (!(key in this.ctx.mapLayers)) return false;
    const allowed = getAllowedLayerKeys((SITE_VARIANT || 'full') as MapVariant);
    if (!allowed.has(key)) return false;
    const renderer: RendererKind = this.ctx.map?.isGlobeMode?.()
      ? 'globe'
      : (this.ctx.map?.isDeckGLActive?.() ? 'deck' : 'svg');
    return isLayerCommandAllowed(
      key,
      this.ctx.mapLayers[key],
      renderer,
      hasPremiumAccess(getAuthState()),
    );
  }

  private hasExecutableLayerPreset(action: string): boolean {
    if (action === 'none') return true;
    if (action === 'all') {
      return Object.keys(this.ctx.mapLayers).some((key) => this.isLayerCommandExecutable(key));
    }
    const primaryLayers = LAYER_PRESET_PRIMARY_LAYERS[action];
    if (!primaryLayers) return false;
    // Minimal promises both of its named layers. Larger presets may contain
    // contextual extras (for example waterways in military); require at least
    // one defining layer so an incidental overlap cannot advertise the preset.
    if (action === 'minimal') {
      return primaryLayers.every((key) => this.isLayerCommandExecutable(key));
    }
    return primaryLayers.some((key) => this.isLayerCommandExecutable(key));
  }

  private hasVisibleLayerPreset(action: string): boolean {
    if (action === 'none') return true;
    if (action === 'all') {
      return Object.keys(this.ctx.mapLayers).some((key) => this.isLayerCommandExecutable(key));
    }
    return (LAYER_PRESETS[action] ?? []).some((key) => this.isLayerCommandExecutable(key));
  }

  private isSearchResultExecutable(result: SearchResult): boolean {
    if (!this.isSearchResultVisible(result)) return false;
    const requiredLayer = this.resultRequiredLayer(result);
    if (requiredLayer && !this.isEntityLayerExecutable(requiredLayer)) return false;
    if (
      this.ctx.map?.isGlobeMode?.()
      && (
        requiredLayer === 'flights'
        || [
          'hotspot', 'conflict', 'base', 'pipeline', 'cable', 'datacenter', 'nuclear', 'irradiator',
          'techcompany', 'ailab', 'startup', 'techevent', 'techhq', 'accelerator',
          'exchange', 'financialcenter', 'centralbank', 'commodityhub',
        ]
          .includes(result.type)
      )
    ) return false;
    switch (result.type) {
      case 'news':
        return this.resolveExecutableNewsPanel((result.data as NewsItem).link) !== null;
      case 'market':
        return this.ctx.panelSettings.markets?.enabled === true
          && this.hasLivePanelTarget('markets');
      case 'prediction':
        return this.ctx.panelSettings.polymarket?.enabled === true
          && this.hasLivePanelTarget('polymarket');
      case 'flight':
        return hasPremiumAccess(getAuthState());
      case 'headline':
        // Fetched for the query a person typed, and opens a publisher page:
        // never issued to an agent as something it can run.
      case 'alert':
        // Human-only: WebMcpSearchController excludes the alert source from
        // agent search, and this keeps a forged or stale key from opening one.
        return false;
      default:
        return true;
    }
  }

  private isSearchResultVisible(result: SearchResult): boolean {
    if (result.type === 'flight' && !hasPremiumAccess(getAuthState())) return false;
    const requiredLayer = this.resultRequiredLayer(result);
    if (!requiredLayer) return true;
    return getAllowedLayerKeys((SITE_VARIANT || 'full') as MapVariant).has(requiredLayer);
  }

  private isEntityLayerExecutable(layer: keyof MapLayers): boolean {
    const allowed = getAllowedLayerKeys((SITE_VARIANT || 'full') as MapVariant);
    if (!allowed.has(layer)) return false;
    const renderer: RendererKind = this.ctx.map?.isGlobeMode?.()
      ? 'globe'
      : (this.ctx.map?.isDeckGLActive?.() ? 'deck' : 'svg');
    return isLayerExecutable(
      layer,
      renderer,
    ) && isLayerEntitled(layer, hasPremiumAccess(getAuthState()));
  }

  private resultRequiredLayer(result: SearchResult): keyof MapLayers | null {
    switch (result.type) {
      case 'hotspot': return 'hotspots';
      case 'conflict': return 'conflicts';
      case 'base': return 'bases';
      case 'pipeline': return 'pipelines';
      case 'cable': return 'cables';
      case 'datacenter': return 'datacenters';
      case 'nuclear': return 'nuclear';
      case 'irradiator': return 'irradiators';
      case 'earthquake': return 'natural';
      case 'outage': return 'outages';
      case 'techcompany':
      case 'techhq': return 'techHQs';
      case 'startup': return 'startupHubs';
      case 'techevent': return 'techEvents';
      case 'accelerator': return 'accelerators';
      case 'ailab': return 'aiLabs';
      case 'exchange': return 'stockExchanges';
      case 'financialcenter': return 'financialCenters';
      case 'centralbank': return 'centralBanks';
      case 'commodityhub': return 'commodityHubs';
      case 'flight': {
        const layer = (result.data as { layer?: unknown }).layer;
        return layer === 'military' ? 'military' : 'flights';
      }
      default: return null;
    }
  }

  updateFlightSource(
    adsb: PositionSample[],
    military: MilitaryFlight[],
    adsbUpdatedAt = Date.now(),
  ): void {
    if (this.destroyed) return;
    this.latestAdsb = [...adsb];
    this.latestMilitary = [...military];
    this.latestAdsbUpdatedAt = adsbUpdatedAt;
    if (!this.ctx.searchModal) return;
    if (!hasPremiumAccess(getAuthState())) {
      this.flightSearchItems = [];
      this.flightSourceExpiresAt = 0;
      this.liveFlightOverlay = [];
      this.ctx.searchModal.registerSource('flight', []);
      return;
    }
    const now = Date.now();
    const mergedAdsb = this.mergeLiveAdsb(adsb, this.pruneLiveFlightOverlay(now));
    this.flightSearchItems = SearchManager.buildFlightSearchItems(
      mergedAdsb,
      military,
      adsbUpdatedAt,
      now,
    );
    this.publishCurrentFlightSearchItems(now);
  }

  private publishCurrentFlightSearchItems(
    now: number,
    options?: { updateVisibleMetrics?: boolean },
  ): void {
    this.flightSearchItems = this.flightSearchItems.filter((item) => item.expiresAt > now);
    this.flightSourceExpiresAt = this.flightSearchItems.length > 0
      ? Math.min(...this.flightSearchItems.map((item) => item.expiresAt))
      : 0;
    this.ctx.searchModal?.registerSource('flight', this.flightSearchItems.map((item) => ({
      id: item.id,
      title: item.title,
      subtitle: item.subtitle,
      data: item.data,
    })), options);
  }

  updateSearchIndex(options?: { updateVisibleMetrics?: boolean }): void {
    if (!this.ctx.searchModal) return;

    const sourceOptions = { updateVisibleMetrics: options?.updateVisibleMetrics !== false };
    if (this.flightSourceExpiresAt > 0 && Date.now() >= this.flightSourceExpiresAt) {
      this.publishCurrentFlightSearchItems(Date.now(), sourceOptions);
    }
    this.syncPanelSearchIndex(sourceOptions);
    this.ctx.searchModal.registerSource('country', this.buildCountrySearchItems(), sourceOptions);

    // Newest first before the cut: allNews is in panel order, so cutting that
    // dropped whole panels, however new their items were.
    const newest = this.ctx.allNews
      .map(n => ({ n, pubMs: effectivePubDateMs(n) }))
      .sort((a, b) => b.pubMs - a.pubMs)
      .slice(0, 500);
    const newsItems = newest.map(({ n, pubMs }) => {
      const sourceLabel = itemAttribution(n).publisher;
      const age = pubMs > 0 ? formatTime(new Date(pubMs)) : '';
      return {
        id: n.link,
        title: withoutOwnSourceSuffix(n.title, n.publisher?.trim() || n.source),
        subtitle: age ? `${sourceLabel} · ${age}` : sourceLabel,
        matchSubtitle: sourceLabel,
        publishedAt: pubMs,
        data: n,
      };
    });
    console.log(`[Search] Indexing ${newsItems.length} news items (allNews total: ${this.ctx.allNews.length})`);
    this.ctx.searchModal.registerSource('news', newsItems, sourceOptions);
    // Only rows this source can return: a headline that is loaded but not
    // indexed here must still come back from the server history.
    const loadedNewsSearchText = new Map<string, string[]>();
    const loadedNewsSearchTextByLink = new Map<string, string[]>();
    for (const item of newsItems) {
      const titleKey = headlineTitleKey(item.title);
      const searchable = normalizeSearchText(`${item.title}\n${item.matchSubtitle}`);
      // Title and publisher on separate lines: a query never spans both.
      const texts = loadedNewsSearchText.get(titleKey) ?? [];
      texts.push(searchable);
      loadedNewsSearchText.set(titleKey, texts);
      if (item.id) {
        const byLink = loadedNewsSearchTextByLink.get(item.id) ?? [];
        byLink.push(searchable);
        loadedNewsSearchTextByLink.set(item.id, byLink);
      }
    }
    this.loadedNewsSearchText = loadedNewsSearchText;
    this.loadedNewsSearchTextByLink = loadedNewsSearchTextByLink;
    // A headline that just left the loaded news is listed from the history.
    this.headlineHistory.onLoadedNewsChange();

    this.ctx.searchModal.registerSource('prediction', this.ctx.latestPredictions.map(p => ({
      id: p.title,
      title: p.title,
      subtitle: `${Math.round(p.yesPrice)}% probability`,
      data: p,
    })), sourceOptions);

    this.ctx.searchModal.registerSource('market', this.buildMarketSearchItems(), sourceOptions);

    if (SITE_VARIANT === 'tech') {
      this.ctx.searchModal.registerSource('techevent', this.ctx.latestTechEvents.map((e) => ({
        id: e.id,
        title: e.title,
        subtitle: `${e.location} • ${new Date(e.startDate).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`,
        data: e,
      })), sourceOptions);
    }
  }

  /**
   * Feeds CMD+K two panel sets: `active` (currently enabled) and `available`
   * (every entitled panel the user could cross-enable on this variant — all
   * of ALL_PANELS merge into panelSettings per App.ts). The modal surfaces
   * available-but-disabled panels with an "Add" affordance; selecting one
   * routes through enablePanel(). Without the available set, search could
   * only jump to panels already on screen — the core discoverability gap.
   */
  private syncPanelSearchIndex(options?: { updateVisibleMetrics?: boolean }): void {
    if (!this.ctx.searchModal) return;
    const hasPremium = hasPremiumAccess(getAuthState());
    this.ctx.searchModal.setActivePanels(
      Object.entries(this.ctx.panelSettings).filter(([, v]) => v.enabled).map(([k]) => k),
      options,
    );
    this.ctx.searchModal.setAvailablePanels(
      Object.keys(this.ctx.panelSettings).filter((k) => {
        // Keep unregistered/dynamic keys out of search; the resolver would
        // otherwise return a disabled synthetic fallback for unknown keys.
        const cfg = ALL_PANELS[k] ? getEffectivePanelConfig(k, SITE_VARIANT) : undefined;
        return cfg ? isPanelEntitled(k, cfg, hasPremium) : false;
      }),
      options,
    );
  }

  private buildMarketSearchItems(): { id: string; title: string; subtitle: string; searchText?: string; data: unknown }[] {
    const liveItems = this.ctx.latestMarkets.map((m) => ({
      id: m.symbol,
      title: `${m.symbol} - ${m.name}`,
      subtitle: `$${m.price?.toFixed(2) || 'N/A'}`,
      data: m as unknown,
    }));
    if (this.ctx.panelSettings.markets?.enabled !== true) return liveItems;

    const seen = new Set(liveItems.map((item) => item.id.toUpperCase()));
    const staticItems: { id: string; title: string; subtitle: string; searchText?: string; data: unknown }[] = [];
    // searchText keeps the English category so it still matches under a translated subtitle.
    const marketsLabel = t('panels.markets', { defaultValue: 'Markets' });
    const commoditiesLabel = t('header.panelCatCommodities', { defaultValue: 'Commodities' });
    const cryptoLabel = t('panels.crypto', { defaultValue: 'Crypto' });
    for (const sym of MARKET_SYMBOLS) {
      const key = sym.symbol.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      staticItems.push({
        id: sym.symbol,
        title: `${sym.display} - ${sym.name}`,
        subtitle: marketsLabel,
        searchText: `${sym.symbol} ${sym.display} ${sym.name} Markets`,
        data: { symbol: sym.symbol, name: sym.name },
      });
    }
    for (const comm of COMMODITIES) {
      const key = comm.symbol.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      staticItems.push({
        id: comm.symbol,
        title: `${comm.display} - ${comm.name}`,
        subtitle: commoditiesLabel,
        searchText: `${comm.symbol} ${comm.display} ${comm.name} Commodities`,
        data: { symbol: comm.symbol, name: comm.name },
      });
    }
    for (const [id, meta] of Object.entries(CRYPTO_MAP)) {
      const key = meta.symbol.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      staticItems.push({
        id: meta.symbol,
        title: `${meta.symbol} - ${meta.name}`,
        subtitle: cryptoLabel,
        searchText: `${id} ${meta.symbol} ${meta.name} Crypto`,
        data: { symbol: meta.symbol, name: meta.name },
      });
    }
    return [...liveItems, ...staticItems];
  }

  private buildCountrySearchItems(): { id: string; title: string; subtitle: string; searchText?: string; data: { code: string; name: string } }[] {
    const cachedScores = getCachedCountryScores();
    const panelScores = (this.ctx.panels.cii as CIIPanel | undefined)?.getScores() ?? [];
    const scores = cachedScores.length > 0
      ? cachedScores
      : panelScores;
    const ciiByCode = new Map(scores.map((score) => [score.code, score]));
    return Object.entries(TIER1_COUNTRIES).map(([code, name]) => {
      const score = ciiByCode.get(code);
      const aliases = CURATED_COUNTRIES[code]?.searchAliases
        .map((alias) => alias.trim())
        .filter(Boolean)
        .join(' ');
      return {
        id: code,
        title: `${CountryIntelManager.toFlagEmoji(code)} ${name}`,
        subtitle: score ? `Country instability: ${score.score}/100 • ${score.level}` : 'Country Brief',
        ...(aliases ? { searchText: aliases } : {}),
        data: { code, name },
      };
    });
  }
}
