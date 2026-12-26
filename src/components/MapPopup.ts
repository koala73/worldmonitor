import type { ConflictFigure, ConflictZone, Hotspot, HotspotActivity, NewsItem, NewsLocationMarker, MilitaryBase, StrategicWaterway, APTGroup, NuclearFacility, EconomicCenter, GammaIrradiator, Pipeline, UnderseaCable, CableAdvisory, RepairShip, InternetOutage, AIDataCenter, AisDisruptionEvent, SocialUnrestEvent, MilitaryFlight, MilitaryVessel, MilitaryFlightCluster, MilitaryVesselCluster, NaturalEvent, Port, Spaceport, CriticalMineralProject, CyberThreat } from '@/types';
import type { TradeRouteSegment } from '@/config/trade-routes';
import type { AirportDelayAlert, PositionSample } from '@/services/aviation';
import type { Earthquake } from '@/services/earthquakes';
import type { WeatherAlert } from '@/services/weather';
import type { CrossBorderPoint } from '@/services/displacement';
import { renderDisplacementPopup, type DisplacementMarker } from './displacement-marker';
import { renderCrossBorderPopup } from './cross-border-marker';
import type { RadiationObservation } from '@/services/radiation';
import { UNDERSEA_CABLES, getCableSegments } from '@/config/geo-map';
import type { StartupHub, Accelerator, TechHQ, CloudRegion } from '@/config/tech-geo';
import type { AIResearchLab, AIResearchLabSite } from '@/types';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';
import { conflictFigureSourceLink } from '@/components/conflict-figure';
import { parseLocalDate } from '@/utils/calendar-date';
import { assessCorroboration, corroborationLabelHtml, evidenceFromItem } from '@/utils/corroboration-flag';
import { isMobileDevice, getCSSColor } from '@/utils';
import { TransitChart } from '@/utils/transit-chart';
import { eventAnchorFor, evidenceDetailFor, hasImageryRow, imagerySubtitleFor, imageryTargetFor, mountImageryRow, renderImageryRow, type EventCompareHooks } from './map-popup-imagery';
import { mountFireMosaic, renderFireDetectionPopup, type FireDetectionPopupData } from './map-popup-fire';
import { renderHormuzBypassPopup, type HormuzBypassPopupData } from './map-popup-hormuz';
import { renderAllDataCenterPopup } from './map-popup-all-data-center';
import type { DataCenterPoint } from '@/services/all-data-centers';
import { ORBITAL_EVENT_COMPARE_EVENT, ORBITAL_EVIDENCE_EVENT, type OrbitalEventCompareDetail } from '@/services/orbital/evidence-event';
import { HS2RingChart } from '@/utils/hs2-ring-chart';
import type { GetChokepointStatusResponse, TransitDayCount } from '@/services/supply-chain';
import { fetchChokepointHistory } from '@/services/supply-chain';
import { t, getCurrentLanguageTag, getLocale } from '@/services/i18n';
import { effectivePubDateMs } from '@/services/feed-date';
import { chipCountPrefix, datacenterAttributionKey, formatCompactChips, formatDatacenterPower, formatUsdAmount, isEpochDatacenter, isEpochFrontierDatacenter, EPOCH_GPU_CLUSTERS_URL, EPOCH_FRONTIER_DATA_CENTERS_URL, SOVEREIGN_AI_INDEX_URL } from './datacenter-popup-format';
import type { ReservoirLevel } from '@/services/climate';
import type { CyberIncident } from '../../shared/cyber-incidents';
import { renderCyberIncidentPopup } from './map-popup-cyber-incident';
import {
  RESERVOIR_PROCESSING_URL,
  RESERVOIR_ATL06_SOURCE_URL,
  RESERVOIR_SOURCE_URL,
  formatMetres,
  formatMonth,
  formatSignedMetres,
  reservoirMeasured,
  reservoirPlace,
  reservoirSparkline,
  reservoirChipTone,
  statusLabel as reservoirStatusLabel,
  reservoirNextPassText,
} from './reservoir-levels-view';
import { reservoirCard } from './reservoir-card';
import { fillWaterExtentRow, renderWaterExtentRow, WATER_UNAVAILABLE } from './water-card';
import { fetchHotspotContext, formatArticleDate, extractDomain, type GdeltArticle } from '@/services/gdelt-intel';
import { getWingbitsLiveFlight } from '@/services/wingbits';
import { isFeatureAvailable } from '@/services/runtime-config';
import { getNaturalEventIcon } from '@/services/eonet';
import { getHotspotEscalation, getEscalationChange24h } from '@/services/hotspot-escalation';
import type { CableObservation } from '@/services/cable-evidence';
import { getCableHealthRecord, getLastCableIncident } from '@/services/cable-health';
import { nameToCountryCode } from '@/services/country-geometry';
import { sparkline } from '@/utils/sparkline';
import { vesselTypeLabel } from '@/utils/vessel-type-label';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { hasPremiumAccess } from '@/services/panel-gating';
import { trackGateHit } from '@/services/analytics';
import { bindCyberNetworkSection, renderCyberNetworkSection } from './cyber-network-info';
import { renderPopupSourceLinks } from './map-popup-source-links';
import { overlayHistory, type OverlayCloseOrigin, type OverlayOpenHandle } from '@/utils/overlay-history';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { loadReservoirLevelsById, loadReservoirNextPasses } from '@/services/climate/reservoir-context-loader';
import { STRATEGIC_RESERVOIR_SITES, reservoirAtSite } from '@/services/climate/reservoir-context';
import { aptSectorLabel, aptTacticLabel, countryLabel, datacenterSectorLabel, isSameLocation, localizeRelativePlace, lookupLabel, parseGdeltReportTitle, severityLabel, statusLabel, storageFacilityTypeLabel, weatherEventLabel } from './map-popup-i18n';
import { closestEventTarget, getEventElement } from '@/utils/event-element';


// ── Static HS2 sector breakdown per chokepoint ────────────────────────────────
// Based on IEA/UNCTAD estimated trade composition. Updated periodically.
// Each entry: [label, share (0-100), color]
const CHOKEPOINT_HS2_SECTORS: Record<string, Array<{ label: string; share: number; color: string }>> = {
  suez:            [{ label: 'Energy', share: 30, color: '#f97316' }, { label: 'Machinery', share: 22, color: '#3b82f6' }, { label: 'Chemicals', share: 16, color: '#a855f7' }, { label: 'Food', share: 14, color: '#22c55e' }, { label: 'Other', share: 18, color: '#64748b' }],
  malacca_strait:  [{ label: 'Energy', share: 34, color: '#f97316' }, { label: 'Electronics', share: 25, color: '#3b82f6' }, { label: 'Chemicals', share: 14, color: '#a855f7' }, { label: 'Food', share: 12, color: '#22c55e' }, { label: 'Other', share: 15, color: '#64748b' }],
  hormuz_strait:   [{ label: 'Energy', share: 78, color: '#f97316' }, { label: 'Chemicals', share: 9, color: '#a855f7' }, { label: 'Food', share: 7, color: '#22c55e' }, { label: 'Other', share: 6, color: '#64748b' }],
  bab_el_mandeb:   [{ label: 'Energy', share: 32, color: '#f97316' }, { label: 'Machinery', share: 20, color: '#3b82f6' }, { label: 'Chemicals', share: 15, color: '#a855f7' }, { label: 'Food', share: 13, color: '#22c55e' }, { label: 'Other', share: 20, color: '#64748b' }],
  panama:          [{ label: 'Bulk', share: 28, color: '#eab308' }, { label: 'Energy', share: 18, color: '#f97316' }, { label: 'Containers', share: 35, color: '#3b82f6' }, { label: 'Other', share: 19, color: '#64748b' }],
  taiwan_strait:   [{ label: 'Electronics', share: 40, color: '#3b82f6' }, { label: 'Machinery', share: 22, color: '#6366f1' }, { label: 'Energy', share: 14, color: '#f97316' }, { label: 'Chemicals', share: 12, color: '#a855f7' }, { label: 'Other', share: 12, color: '#64748b' }],
  cape_of_good_hope: [{ label: 'Bulk', share: 35, color: '#eab308' }, { label: 'Energy', share: 22, color: '#f97316' }, { label: 'Containers', share: 28, color: '#3b82f6' }, { label: 'Other', share: 15, color: '#64748b' }],
  gibraltar:       [{ label: 'Containers', share: 30, color: '#3b82f6' }, { label: 'Energy', share: 25, color: '#f97316' }, { label: 'Bulk', share: 20, color: '#eab308' }, { label: 'Other', share: 25, color: '#64748b' }],
  bosphorus:       [{ label: 'Energy', share: 58, color: '#f97316' }, { label: 'Bulk', share: 18, color: '#eab308' }, { label: 'Containers', share: 14, color: '#3b82f6' }, { label: 'Other', share: 10, color: '#64748b' }],
};

function renderSectorRing(sectors: Array<{ label: string; share: number; color: string }>): string {
  const R = 28;
  const cx = 36;
  const cy = 36;
  const circumference = 2 * Math.PI * R;
  let cumulativeOffset = 0;
  const segments = sectors.map(s => {
    const dash = (s.share / 100) * circumference;
    const segment = `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${s.color}" stroke-width="10" stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}" stroke-dashoffset="${(-cumulativeOffset).toFixed(2)}" />`;
    cumulativeOffset += dash;
    return segment;
  });
  const legend = sectors.map(s => `<span class="sector-legend-item"><span class="sector-dot" style="background:${s.color}"></span>${escapeHtml(s.label)}&nbsp;${s.share}%</span>`).join(' \u00B7 ');
  return `
    <div class="sector-ring-wrap">
      <svg width="72" height="72" viewBox="0 0 72 72" style="transform:rotate(-90deg)">${segments.join('')}</svg>
      <div class="sector-legend">${legend}</div>
    </div>`;
}

function formatPositionSource(source: string): string {
  if (source === 'POSITION_SOURCE_WINGBITS') {
    return '<a href="https://wingbits.com?utm_source=worldmonitor&utm_medium=referral&utm_campaign=worldmonitor" target="_blank" rel="noopener" style="color:inherit">wingbits.com</a>';
  }
  if (source === 'POSITION_SOURCE_OPENSKY') {
    return '<a href="https://opensky-network.org" target="_blank" rel="noopener" style="color:inherit">opensky-network.org</a>';
  }
  return escapeHtml(source);
}

function formatMilitaryFlightSource(source: string | undefined): string {
  if (!source) return escapeHtml(t('popups.militaryFlight.attribution'));
  const providers: Record<string, { label: string; url: string }> = {
    'adsb.lol': { label: 'adsb.lol (ODbL)', url: 'https://api.adsb.lol' },
    'airplanes.live': { label: 'airplanes.live', url: 'https://api.airplanes.live' },
    'adsb.fi': { label: 'adsb.fi', url: 'https://opendata.adsb.fi' },
    wingbits: { label: 'Wingbits', url: 'https://wingbits.com' },
    opensky: { label: 'OpenSky Network', url: 'https://opensky-network.org' },
  };
  const provider = providers[source];
  const renderedSource = provider
    ? `<a href="${provider.url}" target="_blank" rel="noopener" style="color:inherit">${provider.label}</a>`
    : escapeHtml(source);
  return `${escapeHtml(t('popups.source'))}: ${renderedSource}`;
}

const HOTSPOT_ACTIVITY_LABELS: Record<HotspotActivity, () => string> = {
  breaking: () => t('popups.hotspotActivity.breaking'),
  high: () => t('popups.hotspotActivity.high'),
  elevated: () => t('popups.hotspotActivity.elevated'),
  recent: () => t('popups.hotspotActivity.recent'),
  monitoring: () => t('popups.monitoring'),
};

function fmtUtcTime(utc: string | undefined): string {
  if (!utc) return '\u2014';
  const d = new Date(utc.includes('T') ? utc : utc.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? '\u2014' : d.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });
}

function fmtDelayMin(min: number | undefined): string {
  if (min === undefined || min === 0) return '';
  return `<span style="color:${min > 0 ? '#f97316' : '#22c55e'};font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin-left:3px">${min > 0 ? '+' : ''}${min}m</span>`;
}

/** A news marker's popup: its title and, when known, the cluster's corroboration (#9213). */
type NewsPopupData = Pick<NewsLocationMarker, 'title' | 'corroboration'>;

export type PopupType = 'conflict' | 'hotspot' | 'earthquake' | 'weather' | 'weatherGroup' | 'base' | 'waterway' | 'apt' | 'cyberThreat' | 'cyberIncident' | 'nuclear' | 'economic' | 'irradiator' | 'pipeline' | 'cable' | 'cable-advisory' | 'repair-ship' | 'outage' | 'datacenter' | 'allDataCenter' | 'ais' | 'hormuzBypass' | 'protest' | 'protestCluster' | 'flight' | 'aircraft' | 'militaryFlight' | 'militaryVessel' | 'militaryFlightCluster' | 'militaryVesselCluster' | 'natEvent' | 'port' | 'spaceport' | 'mineral' | 'startupHub' | 'cloudRegion' | 'techHQ' | 'accelerator' | 'aiLab' | 'techEvent' | 'techHQCluster' | 'techEventCluster' | 'stockExchange' | 'financialCenter' | 'centralBank' | 'commodityHub' | 'iranEvent' | 'gpsJamming' | 'radiation' | 'news' | 'crossBorder' | 'displacement' | 'storageFacility' | 'reservoirLevel' | 'fireDetection';

interface TechEventPopupData {
  id: string;
  title: string;
  location: string;
  lat: number;
  lng: number;
  country: string;
  startDate: string;
  endDate: string;
  url: string | null;
  daysUntil: number;
}

interface TechHQClusterData {
  items: TechHQ[];
  city: string;
  country: string;
  count?: number;
  faangCount?: number;
  unicornCount?: number;
  publicCount?: number;
  sampled?: boolean;
}

interface TechEventClusterData {
  items: TechEventPopupData[];
  location: string;
  country: string;
  count?: number;
  soonCount?: number;
  sampled?: boolean;
}

interface GpsJammingPopupData {
  h3: string;
  lat: number;
  lon: number;
  level: 'medium' | 'high';
  pct: number;
  affectedAircraft: number;
  totalAircraft: number;
}

interface IranEventPopupData {
  id: string;
  title: string;
  category: string;
  sourceUrl: string;
  latitude: number;
  longitude: number;
  locationName: string;
  timestamp: string | number;
  severity: string;
  relatedEvents?: IranEventPopupData[];
}

/** Weather alerts drawn at one map point (#11863), most severe first. */
interface WeatherGroupPopupData {
  alerts: WeatherAlert[];
}

// Finance popup data types
interface StockExchangePopupData {
  id: string;
  name: string;
  shortName: string;
  city: string;
  country: string;
  tier: string;
  marketCap?: number;
  tradingHours?: string;
  timezone?: string;
  description?: string;
}

interface FinancialCenterPopupData {
  id: string;
  name: string;
  city: string;
  country: string;
  type: string;
  gfciRank?: number;
  specialties?: string[];
  description?: string;
}

interface CentralBankPopupData {
  id: string;
  name: string;
  shortName: string;
  city: string;
  country: string;
  type: string;
  currency?: string;
  description?: string;
}

interface CommodityHubPopupData {
  id: string;
  name: string;
  city: string;
  country: string;
  type: string;
  commodities?: string[];
  description?: string;
}

interface ProtestClusterData {
  items: SocialUnrestEvent[];
  country: string;
  count?: number;
  riotCount?: number;
  highSeverityCount?: number;
  verifiedCount?: number;
  totalFatalities?: number;
  sampled?: boolean;
}

interface StorageFacilityPopupData {
  id: string;
  name: string;
  operator: string;
  facilityType: string;
  country: string;
  capacityDisplay: string;
  badge: string;
  lat?: number;
  lon?: number;
  cropHalfSizeKm?: number;
}

interface PopupData {
  type: PopupType;
  data: ConflictZone | Hotspot | Earthquake | WeatherAlert | WeatherGroupPopupData | MilitaryBase | StrategicWaterway | APTGroup | CyberThreat | CyberIncident | NuclearFacility | EconomicCenter | GammaIrradiator | Pipeline | UnderseaCable | CableAdvisory | RepairShip | InternetOutage | AIDataCenter | AisDisruptionEvent | SocialUnrestEvent | AirportDelayAlert | PositionSample | MilitaryFlight | MilitaryVessel | MilitaryFlightCluster | MilitaryVesselCluster | NaturalEvent | Port | Spaceport | CriticalMineralProject | StartupHub | CloudRegion | TechHQ | Accelerator | AIResearchLabSite | TechEventPopupData | TechHQClusterData | TechEventClusterData | ProtestClusterData | StockExchangePopupData | FinancialCenterPopupData | CentralBankPopupData | CommodityHubPopupData | IranEventPopupData | GpsJammingPopupData | RadiationObservation | NewsPopupData | DisplacementMarker | CrossBorderPoint | StorageFacilityPopupData | ReservoirLevel | FireDetectionPopupData | DataCenterPoint;
  relatedNews?: NewsItem[];
  x: number;
  y: number;
}

/**
 * Popup for the alerts drawn at one map point (see groupWeatherAlertsByPoint):
 * a lone alert opens directly, several open as a list whose members each open.
 */
export function weatherPopupContent(alerts: WeatherAlert[]): Pick<PopupData, 'type' | 'data'> {
  return alerts.length > 1
    ? { type: 'weatherGroup', data: { alerts } }
    : { type: 'weather', data: alerts[0]! };
}

// Agency names stay in English (they are proper names).
const WEATHER_SOURCE_AUTHORITY: Record<string, string> = {
  nws: 'US National Weather Service',
  eccc: 'Environment and Climate Change Canada',
  swic: 'WMO Severe Weather Information Centre',
  imd: 'India Meteorological Department',
};

function weatherSourceUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}


export class MapPopup {
  private container: HTMLElement;
  private popup: HTMLElement | null = null;
  private reservoirScan: AbortController | null = null;
  private onClose?: () => void;
  private cableAdvisories: CableAdvisory[] = [];
  private repairShips: RepairShip[] = [];
  private chokepointData: GetChokepointStatusResponse | null = null;
  private transitChart: TransitChart | null = null;
  // Session-scoped cache: history is now lazy-loaded via GetChokepointHistory
  // when a waterway popup opens (main status RPC omits it to keep payloads small).
  private static historyCache = new Map<string, TransitDayCount[]>();
  private static historyInflight = new Set<string>();
  private isMobileSheet = false;
  private openConflict: ConflictZone | null = null;
  private sheetTouchStartY: number | null = null;
  private sheetCurrentOffset = 0;
  private readonly mobileDismissThreshold = 96;
  private outsideDismissArmed = false;
  private outsideDismissArmTimeoutId: number | null = null;
  private mapPopupHistoryOpen: OverlayOpenHandle | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public setChokepointData(data: GetChokepointStatusResponse | null): void {
    this.chokepointData = data;
  }

  /** Satellite imagery row (#10713 unit 1); kept out of the per-type renderers so they stay untouched. */
  private disposeImagery: (() => void) | null = null;

  private mountImagery(data: PopupData): void {
    const target = imageryTargetFor(data.type, data.data);
    const popup = this.popup;
    if (!target || !popup) return;
    const host = popup.querySelector<HTMLElement>('.popup-body') ?? popup;
    const subtitle = imagerySubtitleFor(data.type, data.data);
    const mountRow = (): void => {
      const holder = document.createElement('div');
      setTrustedHtml(holder, trustedHtml(renderImageryRow(subtitle), 'imagery row markup escapes every value'));
      const row = holder.firstElementChild as HTMLElement | null;
      if (!row) return;
      host.appendChild(row);
      const anchor = eventAnchorFor(data.type, data.data);
      let eventCompare: EventCompareHooks | undefined;
      let unsubscribeAuth: (() => void) | null = null;
      if (anchor !== null) {
        const access = hasPremiumAccess(getAuthState()) ? 'open' : 'locked';
        if (access === 'locked') trackGateHit('orbital-event-compare');
        eventCompare = {
          anchor,
          access,
          onOpen: (picked, pickedAnchor, pair) => {
            this.hide();
            const detail: OrbitalEventCompareDetail = { point: picked.point, anchor: pickedAnchor, pair };
            window.dispatchEvent(new CustomEvent(ORBITAL_EVENT_COMPARE_EVENT, { detail }));
          },
        };
        // Access confirmed after the popup opened (sign-in or entitlements still loading) unlocks the row in place.
        if (access === 'locked') {
          const unlock = (state = getAuthState()) => {
            if (this.popup !== popup || !hasPremiumAccess(state)) return;
            this.disposeImagery?.();
            this.disposeImagery = null;
            row.remove();
            mountRow();
          };
          const unsubscribeSignIn = subscribeAuthState((state) => unlock(state));
          const unsubscribeEntitlement = onEntitlementChange(() => unlock());
          unsubscribeAuth = () => { unsubscribeSignIn(); unsubscribeEntitlement(); };
        }
      }
      const disposeRow = mountImageryRow(row, target, {
        eventCompare,
        onLayout: () => {
          if (this.popup === popup && !this.isMobileSheet) this.clampPopupToViewport();
        },
        onOpenEvidence: (picked) => {
          this.hide();
          window.dispatchEvent(new CustomEvent(ORBITAL_EVIDENCE_EVENT, { detail: evidenceDetailFor(picked) }));
        },
      });
      this.disposeImagery = () => {
        unsubscribeAuth?.();
        disposeRow();
      };
    };
    mountRow();
  }

  private disposeFireMosaic: (() => void) | null = null;

  /** The daily mosaic of a fire detection's date (#10713); held to the same flag as the imagery row. */
  private mountFireMosaic(fire: FireDetectionPopupData): void {
    const popup = this.popup;
    if (!popup) return;
    this.disposeFireMosaic = mountFireMosaic(popup, fire, {
      onLayout: () => {
        if (this.popup === popup && !this.isMobileSheet) this.clampPopupToViewport();
      },
    });
  }

  public show(data: PopupData): void {
    this.hide('replacement');

    this.openConflict = data.type === 'conflict' ? data.data as ConflictZone : null;
    this.isMobileSheet = isMobileDevice();
    this.popup = document.createElement('div');
    this.popup.className = this.isMobileSheet ? 'map-popup map-popup-sheet' : 'map-popup';

    const content = this.renderContent(data);
    const imageryRow = hasImageryRow(data.type, data.data);
    setTrustedHtml(this.popup, trustedHtml(this.isMobileSheet
      ? `<button class="map-popup-sheet-handle" aria-label="${t('common.close')}"></button>${content}`
      : content, "legacy direct innerHTML migration"));
    this.hydrateReservoirSections(this.popup);
    if (data.type === 'cable') void this.loadCableEvidence(this.popup, data.data as UnderseaCable);

    // Get container's viewport position for absolute positioning
    const containerRect = this.container.getBoundingClientRect();

    if (this.isMobileSheet) {
      this.popup.style.left = '';
      this.popup.style.top = '';
      this.popup.style.transform = '';
    } else {
      this.positionDesktopPopup(data, containerRect);
    }

    if (data.type === 'fireDetection' && imageryRow) this.mountFireMosaic(data.data as FireDetectionPopupData);
    if (imageryRow) this.mountImagery(data);

    // Append to body to avoid container overflow clipping
    document.body.appendChild(this.popup);

    // Retain the group's DOM so Back restores expansion and scroll state.
    let groupView: { nodes: Node[]; scroll: number; member: HTMLButtonElement } | null = null;

    // Reconcile the cached height against reality AFTER the frame has painted.
    // rAF alone is not enough: rAF callbacks run before that frame's paint, and
    // INP measures input→next paint, so an offsetHeight read there is still
    // inside the interaction window. rAF + setTimeout(0) lands after it.
    // The element is captured so a popup opened in the meantime (show() builds a
    // fresh node) cannot be measured and filed under this popup's type.
    if (!this.isMobileSheet) {
      const popupType = data.type;
      const openedPopup = this.popup;
      // Captured now: positionDesktopPopup has already run, so this is the height
      // THIS popup was placed with.
      const positionedWith = this.lastPositionedHeight;
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (this.popup !== openedPopup || groupView) return;
          this.refreshHeightCache(popupType, data, containerRect, positionedWith);
        }, 0);
      });
    }

    if (data.type === 'datacenter') {
      this.popup.querySelector('.datacenter-details')?.addEventListener('toggle', () => {
        this.clampPopupToViewport();
      });
    }
    if (data.type === 'cyberThreat' && (data.data as CyberThreat).indicatorType === 'ip') {
      bindCyberNetworkSection(this.popup, (data.data as CyberThreat).indicator, () => this.clampPopupToViewport());
    }

    // Mount transit chart for waterway popups after DOM insertion
    if (data.type === 'waterway') {
      const waterway = data.data as StrategicWaterway;
      const cp = this.chokepointData?.chokepoints?.find(
        c => c.id === waterway.chokepointId,
      );
      const chartEl = this.popup.querySelector<HTMLElement>('[data-transit-chart]');
      const cpId = cp?.id ?? '';
      const isPro = hasPremiumAccess(getAuthState());

      if (chartEl && cpId && isPro) {
        const cached = MapPopup.historyCache.get(cpId);
        if (cached && cached.length) {
          this.transitChart = new TransitChart();
          this.transitChart.mount(chartEl, cached);
        } else if (!MapPopup.historyInflight.has(cpId)) {
          // We cache ONLY non-empty successful responses. An empty-array result
          // or error is not cached, so re-opening the popup retries. Caching []
          // would poison the chokepoint for the session — empty-array is
          // truthy in JS, so `cached && cached.length` is false AND
          // `!cached` is also false → neither branch fires, popup stuck on
          // "Loading…". The /get-chokepoint-history gateway tier is "slow"
          // (5-min CF edge cache) so retries stay cheap.
          MapPopup.historyInflight.add(cpId);
          void fetchChokepointHistory(cpId).then(resp => {
            MapPopup.historyInflight.delete(cpId);
            // Re-query keyed by cpId — if the user opened a different popup
            // since this fetch started, the live [data-transit-chart] element
            // belongs to the NEW chokepoint. Matching by id prevents mounting
            // A's history into B's chart container.
            const liveEl = this.popup?.querySelector<HTMLElement>(`[data-transit-chart-id="${cpId}"]`);
            if (!liveEl) return;
            if (resp.history.length) {
              MapPopup.historyCache.set(cpId, resp.history);
              liveEl.textContent = '';
              this.transitChart = new TransitChart();
              this.transitChart.mount(liveEl, resp.history);
            } else {
              liveEl.textContent = t('components.supplyChain.historyUnavailable') || 'History unavailable';
            }
          }).catch(() => {
            MapPopup.historyInflight.delete(cpId);
            const liveEl = this.popup?.querySelector<HTMLElement>(`[data-transit-chart-id="${cpId}"]`);
            if (liveEl) liveEl.textContent = t('components.supplyChain.historyUnavailable') || 'History unavailable';
          });
        }
      }
      // Track PRO gate impression for transit chart — we always render the gate
      // for non-PRO users on chokepoints (history is a PRO feature); this
      // doesn't depend on whether history has resolved.
      if (cpId && !isPro) {
        trackGateHit('chokepoint-transit-chart');
      }

      // Mount HS2 sector ring chart for PRO users
      const sectors = CHOKEPOINT_HS2_SECTORS[waterway.chokepointId];
      if (sectors?.length) {
        const ringEl = this.popup.querySelector<HTMLElement>(`[data-hs2-ring="${waterway.chokepointId}"]`);
        if (ringEl) {
          new HS2RingChart().mount(ringEl, sectors);
        } else if (!hasPremiumAccess(getAuthState())) {
          trackGateHit('chokepoint-sector-ring');
        }
      }
    }

    const openedPopup = this.popup;

    // Close button handler via event delegation on the popup element.
    // This avoids re-querying and re-attaching listeners after innerHTML.
    this.popup.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;
      const member = target.closest<HTMLButtonElement>('[data-vessel-index], [data-weather-index]');
      if (member && !groupView && (data.type === 'militaryVesselCluster' || data.type === 'weatherGroup')) {
        e.stopPropagation();
        const memberHtml = this.renderGroupMember(data, member);
        if (!memberHtml) return;
        groupView = {
          nodes: Array.from(openedPopup.childNodes),
          scroll: openedPopup.scrollTop,
          member,
        };
        setTrustedHtml(openedPopup, trustedHtml(
          (this.isMobileSheet ? `<button class="map-popup-sheet-handle" aria-label="${t('common.close')}"></button>` : '')
            + memberHtml, 'map group member details'));
        openedPopup.scrollTop = 0;
        this.clampPopupToViewport();
        openedPopup.querySelector<HTMLButtonElement>('.popup-back')?.focus({ preventScroll: true });
        return;
      }
      if (target.closest('.popup-back') && groupView) {
        e.stopPropagation();
        const saved = groupView;
        openedPopup.replaceChildren(...saved.nodes);
        groupView = null;
        this.clampPopupToViewport();
        openedPopup.scrollTop = saved.scroll;
        saved.member.focus({ preventScroll: true });
        return;
      }
      if (target.closest('.popup-close') || target.closest('.map-popup-sheet-handle')) {
        this.hide();
        return;
      }
      const atlas = target.closest<HTMLElement>('[data-open-storage-atlas]');
      if (atlas?.dataset.openStorageAtlas) {
        window.dispatchEvent(new CustomEvent('wm:open-storage-atlas', {
          detail: { facilityId: atlas.dataset.openStorageAtlas },
        }));
        this.hide();
        return;
      }
      const toggle = target.closest('.cluster-toggle') as HTMLButtonElement | null;
      if (toggle) {
        e.stopPropagation();
        const hidden = toggle.previousElementSibling as HTMLElement | null;
        if (!hidden) return;
        const expanded = hidden.style.display !== 'none';
        hidden.style.display = expanded ? 'none' : '';
        toggle.textContent = expanded ? (toggle.dataset.more ?? '') : (toggle.dataset.less ?? '');
        // Expanding grows the popup; keep its lower rows on screen.
        this.clampPopupToViewport();
      }
    });

    if (this.isMobileSheet) {
      this.mapPopupHistoryOpen = overlayHistory.openCancelable('map-popup', (origin) => this.hide(origin));
      this.popup.addEventListener('touchstart', this.handleSheetTouchStart, { passive: true });
      this.popup.addEventListener('touchmove', this.handleSheetTouchMove, { passive: false });
      this.popup.addEventListener('touchend', this.handleSheetTouchEnd);
      this.popup.addEventListener('touchcancel', this.handleSheetTouchEnd);
      const popup = this.popup;
      requestAnimationFrame(() => {
        if (this.popup !== popup) return;
        popup.classList.add('open');
        // Remove will-change after slide-in transition to free GPU memory
        popup.addEventListener('transitionend', () => {
          if (this.popup === popup) popup.style.willChange = 'auto';
        }, { once: true });
      });
    }

    this.listenForOutsideDismiss();
  }

  public showRouteBreakdown(
    segment: TradeRouteSegment,
    chokepointIds: string[],
    x: number,
    y: number,
  ): void {
    this.hide();

    // Pick the waypoint with the highest disruption score — this is the driver of the arc
    // color computed in refreshTradeRouteStatus() and must match what the user sees on the arc.
    const allCps = this.chokepointData?.chokepoints ?? [];
    const primaryCpId =
      chokepointIds
        .map(id => ({ id, score: allCps.find(c => c.id === id)?.disruptionScore ?? 0 }))
        .sort((a, b) => b.score - a.score)[0]?.id ?? chokepointIds[0] ?? '';
    const cp = allCps.find(c => c.id === primaryCpId);
    const sectors = primaryCpId ? (CHOKEPOINT_HS2_SECTORS[primaryCpId] ?? []) : [];

    const tierLabel: Record<string, string> = {
      WAR_RISK_TIER_WAR_ZONE: t('popups.mapPopup.warZone'), WAR_RISK_TIER_CRITICAL: severityLabel('critical', { upper: false }),
      WAR_RISK_TIER_HIGH: severityLabel('high', { upper: false }), WAR_RISK_TIER_ELEVATED: severityLabel('elevated', { upper: false }),
      WAR_RISK_TIER_NORMAL: severityLabel('normal', { upper: false }),
    };
    const tierColor: Record<string, string> = {
      WAR_RISK_TIER_WAR_ZONE: '#ef4444', WAR_RISK_TIER_CRITICAL: '#ef4444',
      WAR_RISK_TIER_HIGH: '#f59e0b', WAR_RISK_TIER_ELEVATED: '#f59e0b',
      WAR_RISK_TIER_NORMAL: 'var(--text-dim,#888)',
    };

    const tier = cp?.warRiskTier ?? 'WAR_RISK_TIER_NORMAL';
    const disruptionScore = cp?.disruptionScore ?? 0;
    const scoreColor = disruptionScore > 70 ? '#ef4444' : disruptionScore > 30 ? '#f59e0b' : 'var(--text-dim,#888)';

    const topSectors = sectors.slice(0, 2);
    const sectorHtml = topSectors.length
      ? topSectors.map(s =>
          `<span style="display:inline-flex;align-items:center;gap:3px;margin-right:6px">` +
          `<span style="width:8px;height:8px;border-radius:50%;background:${s.color};display:inline-block"></span>` +
          `<span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1))">${escapeHtml(s.label)} ${s.share}%</span></span>`
        ).join('')
      : `<span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));opacity:.5">${t('popups.mapPopup.noSectorData')}</span>`;

    const html = `
      <div class="popup-header">
        <span class="popup-title" style="font-size:calc(12px * var(--wm-panel-effective-scale, 1))">${escapeHtml(segment.routeName)}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body" style="padding:8px 12px;min-width:200px">
        ${cp ? `<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));font-weight:600;margin-bottom:6px">${escapeHtml(cp.name)}</div>` : ''}
        <div style="display:flex;gap:10px;margin-bottom:6px">
          <span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));opacity:.6">${t('popups.mapPopup.disruption')}</span>
          <span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));font-weight:600;color:${scoreColor}">${Number(disruptionScore).toLocaleString(getLocale())}/${(100).toLocaleString(getLocale())}</span>
        </div>
        <div style="display:flex;gap:10px;margin-bottom:6px">
          <span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));opacity:.6">${t('popups.mapPopup.warRisk')}</span>
          <span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));font-weight:600;color:${tierColor[tier] ?? 'inherit'}">${tierLabel[tier] ?? severityLabel('normal', { upper: false })}</span>
        </div>
        <div style="margin-top:4px">${sectorHtml}</div>
      </div>`;

    this.isMobileSheet = false;
    this.popup = document.createElement('div');
    this.popup.className = 'map-popup map-popup-route-breakdown';
    setTrustedHtml(this.popup, trustedHtml(html, "legacy direct innerHTML migration"));

    const containerRect = this.container.getBoundingClientRect();
    this.positionDesktopPopup({ x, y, type: 'waterway', data: {} as never }, containerRect);
    document.body.appendChild(this.popup);

    this.popup.addEventListener('click', (e) => {
      if (closestEventTarget(e.target, '.popup-close')) this.hide();
    });

    this.listenForOutsideDismiss(200);
  }

  /**
   * Measured desktop popup height, keyed by popup type (#4487 INP).
   *
   * Reading `offsetHeight` forces a synchronous layout of the whole document,
   * and this ran inside the click handler of every marker across all three map
   * renderers — the append/measure/remove dance below was a full layout flush on
   * the very task INP measures. Heights are near-constant per popup type, so the
   * first popup of a type pays the measurement and every later one reuses it.
   *
   * Static so the cache survives the per-open `MapPopup` churn. A stale entry is
   * self-correcting in the direction that matters: an under-estimate is pulled
   * back by `clampPopupToViewport`, and `refreshHeightCache` re-measures after
   * paint — off the interaction critical path — so the entry converges.
   */
  private static readonly heightByType = new Map<string, number>();

  /** Height delta worth a visible reposition after the post-paint re-measure. */
  private static readonly HEIGHT_DRIFT_PX = 12;

  /** Height `applyDesktopPosition` last used, so the re-measure can detect drift. */
  private lastPositionedHeight: number | null = null;

  private positionDesktopPopup(data: PopupData, containerRect: DOMRect): void {
    if (!this.popup) return;

    const cached = MapPopup.heightByType.get(data.type);
    if (cached !== undefined) {
      this.applyDesktopPosition(data, containerRect, cached);
      return;
    }

    // First popup of this type: measure off-screen, then remember it.
    this.popup.style.visibility = 'hidden';
    this.popup.style.top = '0';
    this.popup.style.left = '-9999px';
    document.body.appendChild(this.popup);
    const popupHeight = this.popup.offsetHeight;
    document.body.removeChild(this.popup);
    this.popup.style.visibility = '';
    MapPopup.heightByType.set(data.type, popupHeight);

    this.applyDesktopPosition(data, containerRect, popupHeight);
  }

  /**
   * Re-measure the open popup, update the type cache, and correct the position
   * if the height we positioned with was materially wrong.
   *
   * Repositioning matters because the cache key is the popup TYPE, and some
   * types are not one layout: a `waterway` popup renders a transit chart and an
   * HS2 ring only for entitled users, so its height genuinely varies within the
   * key. Clamping alone only rescues downward overflow; an over-estimate would
   * otherwise leave the popup flipped above the click for no reason.
   */
  private refreshHeightCache(
    type: string,
    data: PopupData,
    containerRect: DOMRect,
    positionedWith: number | null,
  ): void {
    if (!this.popup || this.isMobileSheet) return;
    const measured = this.popup.offsetHeight;
    if (measured <= 0) return;
    MapPopup.heightByType.set(type, measured);

    // Sub-pixel and single-line differences are not worth a visible move.
    if (positionedWith !== null && Math.abs(measured - positionedWith) > MapPopup.HEIGHT_DRIFT_PX) {
      this.applyDesktopPosition(data, containerRect, measured);
      this.clampPopupToViewport();
      return;
    }
    this.clampPopupToViewport();
  }

  private applyDesktopPosition(data: PopupData, containerRect: DOMRect, popupHeight: number): void {
    if (!this.popup) return;
    this.lastPositionedHeight = popupHeight;

    const bottomBuffer = 50; // Buffer from viewport bottom
    const preferredTopBuffer = Math.max(60, Math.round(containerRect.top) + 8); // Keep clear of app & map header
    const maxTop = window.innerHeight - popupHeight - bottomBuffer;
    const topBuffer = maxTop >= preferredTopBuffer ? preferredTopBuffer : Math.max(60, maxTop);

    // Convert container-relative coords to viewport coords
    const viewportX = containerRect.left + data.x;
    const viewportY = containerRect.top + data.y;

    // Horizontal positioning — stay inside the map container when it can fit the popup
    const effectivePopupWidth = this.popup?.offsetWidth || 360;
    const fitsContainer = containerRect.width >= effectivePopupWidth + 20;
    const rightBound = fitsContainer
      ? Math.min(window.innerWidth - 20, containerRect.right - 10)
      : window.innerWidth - 20;
    const maxX = rightBound - effectivePopupWidth;
    let left = viewportX + 20;
    if (left > maxX) {
      // Position to the left of click if it would overflow right
      const minX = fitsContainer ? Math.max(10, containerRect.left + 10) : 10;
      left = Math.max(minX, Math.min(maxX, viewportX - effectivePopupWidth - 20));
    }

    // Vertical positioning - prefer below click, but flip above if needed
    const availableBelow = window.innerHeight - viewportY - bottomBuffer;
    const availableAbove = viewportY - topBuffer;

    let top: number;
    if (availableBelow >= popupHeight) {
      // Enough space below - position below click
      top = viewportY + 10;
    } else if (availableAbove >= popupHeight) {
      // Not enough below, but enough above - position above click
      top = viewportY - popupHeight - 10;
    } else {
      // Limited space both ways - position at top buffer
      top = topBuffer;
    }

    // CRITICAL: Ensure popup stays within viewport vertically
    top = Math.max(topBuffer, top);
    if (maxTop > topBuffer) {
      top = Math.min(top, maxTop);
    }

    this.popup.style.left = `${left}px`;
    this.popup.style.top = `${top}px`;
  }

  // Called after async content (e.g. Wingbits live data) makes the popup taller.
  // Nudges the popup upward so it never extends below the viewport.
  private clampPopupToViewport(): void {
    if (!this.popup || this.isMobileSheet) return;
    const rect = this.popup.getBoundingClientRect();
    const bottomBuffer = 20;
    const topBuffer = 60;
    const overflow = rect.bottom - (window.innerHeight - bottomBuffer);
    if (overflow > 0) {
      const currentTop = Number.parseFloat(this.popup.style.top) || 0;
      this.popup.style.top = `${Math.max(topBuffer, currentTop - overflow)}px`;
    }
  }

  /**
   * Close on a tap, click or Escape outside the popup (#11022).
   *
   * The listeners go on now, not after a timer: Chromium runs queued input
   * ahead of timers on a busy main thread, so a quick outside tap could arrive
   * before a deferred listener existed and leave the popup open.
   *
   * The gesture that opened the popup can still be dispatching (show() runs in
   * a marker's click handler) or have a trailing click to come (deck.gl opens
   * on pointerup). Its press began before the popup opened, so an outside
   * event counts only after a new press or key starts: the capture listeners
   * arm the dismissal before the bubbling handler sees that event. A click
   * with no press before it (a scripted click, some assistive technology)
   * still dismisses once the fallback timer has armed it, as it did before.
   */
  private listenForOutsideDismiss(pressLessArmDelayMs = 0): void {
    this.removeOutsideDismissListeners();
    this.outsideDismissArmTimeoutId = window.setTimeout(() => {
      this.outsideDismissArmTimeoutId = null;
      this.armOutsideDismiss();
    }, pressLessArmDelayMs);
    document.addEventListener('pointerdown', this.armOutsideDismiss, true);
    document.addEventListener('touchstart', this.armOutsideDismiss, true);
    document.addEventListener('keydown', this.armOutsideDismiss, true);
    document.addEventListener('click', this.handleOutsideClick);
    document.addEventListener('touchstart', this.handleOutsideClick);
    document.addEventListener('keydown', this.handleEscapeKey);
  }

  private removeOutsideDismissListeners(): void {
    this.outsideDismissArmed = false;
    if (this.outsideDismissArmTimeoutId !== null) {
      window.clearTimeout(this.outsideDismissArmTimeoutId);
      this.outsideDismissArmTimeoutId = null;
    }
    document.removeEventListener('pointerdown', this.armOutsideDismiss, true);
    document.removeEventListener('touchstart', this.armOutsideDismiss, true);
    document.removeEventListener('keydown', this.armOutsideDismiss, true);
    document.removeEventListener('click', this.handleOutsideClick);
    document.removeEventListener('touchstart', this.handleOutsideClick);
    document.removeEventListener('keydown', this.handleEscapeKey);
  }

  private armOutsideDismiss = (): void => {
    this.outsideDismissArmed = true;
  };

  private handleOutsideClick = (e: Event) => {
    if (!this.outsideDismissArmed) return;
    if (this.popup && !this.popup.contains(e.target as Node)) {
      this.hide();
    }
  };

  private handleEscapeKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      this.hide();
    }
  };

  private handleSheetTouchStart = (e: TouchEvent): void => {
    if (!this.popup || !this.isMobileSheet || e.touches.length !== 1) return;

    const target = getEventElement(e.target);
    if (target?.closest('.popup-body') && this.popup.scrollTop > 0) {
      this.sheetTouchStartY = null;
      return;
    }

    this.sheetTouchStartY = e.touches[0]?.clientY ?? null;
    this.sheetCurrentOffset = 0;
    this.popup.classList.add('dragging');
  };

  private handleSheetTouchMove = (e: TouchEvent): void => {
    if (!this.popup || !this.isMobileSheet || this.sheetTouchStartY === null) return;

    const currentY = e.touches[0]?.clientY;
    if (currentY == null) return;

    const delta = Math.max(0, currentY - this.sheetTouchStartY);
    if (delta <= 0) return;

    this.sheetCurrentOffset = delta;
    this.popup.style.transform = `translate3d(0, ${delta}px, 0)`;
    e.preventDefault();
  };

  private handleSheetTouchEnd = (): void => {
    if (!this.popup || !this.isMobileSheet || this.sheetTouchStartY === null) return;

    const shouldDismiss = this.sheetCurrentOffset >= this.mobileDismissThreshold;
    this.popup.classList.remove('dragging');
    this.sheetTouchStartY = null;

    if (shouldDismiss) {
      this.hide();
      return;
    }

    this.sheetCurrentOffset = 0;
    this.popup.style.transform = '';
    this.popup.classList.add('open');
  };

  public hide(origin: OverlayCloseOrigin = 'control'): void {
    for (const timer of this.cableExpiryTimers) window.clearTimeout(timer);
    this.cableExpiryTimers = [];
    this.reservoirScan?.abort();
    this.reservoirScan = null;
    this.transitChart?.destroy();
    this.transitChart = null;
    this.disposeImagery?.();
    this.disposeImagery = null;
    this.disposeFireMosaic?.();
    this.disposeFireMosaic = null;

    this.mapPopupHistoryOpen?.cancel();
    this.mapPopupHistoryOpen = null;

    this.removeOutsideDismissListeners();

    if (this.popup) {
      if (this.isMobileSheet && origin === 'control') overlayHistory.close('map-popup');
      this.popup.removeEventListener('touchstart', this.handleSheetTouchStart);
      this.popup.removeEventListener('touchmove', this.handleSheetTouchMove);
      this.popup.removeEventListener('touchend', this.handleSheetTouchEnd);
      this.popup.removeEventListener('touchcancel', this.handleSheetTouchEnd);
      this.popup.remove();
      this.popup = null;
      this.isMobileSheet = false;
      this.sheetTouchStartY = null;
      this.sheetCurrentOffset = 0;
      this.onClose?.();
    }
  }

  public setCableActivity(advisories: CableAdvisory[], repairShips: RepairShip[]): void {
    this.cableAdvisories = advisories;
    this.repairShips = repairShips;
  }

  private renderContent(data: PopupData): string {
    switch (data.type) {

      case 'conflict':
        return this.renderConflictPopup(data.data as ConflictZone, data.relatedNews);
      case 'hotspot':
        return this.renderHotspotPopup(data.data as Hotspot, data.relatedNews);
      case 'earthquake':
        return this.renderEarthquakePopup(data.data as Earthquake);
      case 'weather':
        return this.renderWeatherPopup(data.data as WeatherAlert);
      case 'weatherGroup':
        return this.renderWeatherGroupPopup(data.data as WeatherGroupPopupData);
      case 'base':
        return this.renderBasePopup(data.data as MilitaryBase);
      case 'waterway':
        return this.renderWaterwayPopup(data.data as StrategicWaterway);
      case 'apt':
        return this.renderAPTPopup(data.data as APTGroup);
      case 'cyberThreat':
        return this.renderCyberThreatPopup(data.data as CyberThreat);
      case 'cyberIncident':
        return renderCyberIncidentPopup(data.data as CyberIncident);
      case 'nuclear':
        return this.renderNuclearPopup(data.data as NuclearFacility);
      case 'economic':
        return this.renderEconomicPopup(data.data as EconomicCenter);
      case 'irradiator':
        return this.renderIrradiatorPopup(data.data as GammaIrradiator);
      case 'pipeline':
        return this.renderPipelinePopup(data.data as Pipeline);
      case 'storageFacility':
        return this.renderStorageFacilityPopup(data.data as StorageFacilityPopupData);
      case 'cable':
        return this.renderCablePopup(data.data as UnderseaCable);
      case 'cable-advisory':
        return this.renderCableAdvisoryPopup(data.data as CableAdvisory);
      case 'repair-ship':
        return this.renderRepairShipPopup(data.data as RepairShip);
      case 'outage':
        return this.renderOutagePopup(data.data as InternetOutage);
      case 'datacenter':
        return this.renderDatacenterPopup(data.data as AIDataCenter);
      case 'allDataCenter':
        return renderAllDataCenterPopup(data.data as DataCenterPoint);
      case 'ais':
        return this.renderAisPopup(data.data as AisDisruptionEvent);
      case 'hormuzBypass':
        return renderHormuzBypassPopup(data.data as HormuzBypassPopupData);
      case 'protest':
        return this.renderProtestPopup(data.data as SocialUnrestEvent);
      case 'protestCluster':
        return this.renderProtestClusterPopup(data.data as ProtestClusterData);
      case 'flight':
        return this.renderFlightPopup(data.data as AirportDelayAlert);
      case 'aircraft':
        return this.renderAircraftPopup(data.data as PositionSample);
      case 'militaryFlight':
        return this.renderMilitaryFlightPopup(data.data as MilitaryFlight);
      case 'militaryVessel':
        return this.renderMilitaryVesselPopup(data.data as MilitaryVessel);
      case 'militaryFlightCluster':
        return this.renderMilitaryFlightClusterPopup(data.data as MilitaryFlightCluster);
      case 'militaryVesselCluster':
        return this.renderMilitaryVesselClusterPopup(data.data as MilitaryVesselCluster);
      case 'natEvent':
        return this.renderNaturalEventPopup(data.data as NaturalEvent);
      case 'port':
        return this.renderPortPopup(data.data as Port);
      case 'spaceport':
        return this.renderSpaceportPopup(data.data as Spaceport);
      case 'mineral':
        return this.renderMineralPopup(data.data as CriticalMineralProject);
      case 'startupHub':
        return this.renderStartupHubPopup(data.data as StartupHub);
      case 'cloudRegion':
        return this.renderCloudRegionPopup(data.data as CloudRegion);
      case 'techHQ':
        return this.renderTechHQPopup(data.data as TechHQ);
      case 'accelerator':
        return this.renderAcceleratorPopup(data.data as Accelerator);
      case 'aiLab':
        return this.renderAILabSitePopup(data.data as AIResearchLabSite);
      case 'techEvent':
        return this.renderTechEventPopup(data.data as TechEventPopupData);
      case 'techHQCluster':
        return this.renderTechHQClusterPopup(data.data as TechHQClusterData);
      case 'techEventCluster':
        return this.renderTechEventClusterPopup(data.data as TechEventClusterData);
      case 'stockExchange':
        return this.renderStockExchangePopup(data.data as StockExchangePopupData);
      case 'financialCenter':
        return this.renderFinancialCenterPopup(data.data as FinancialCenterPopupData);
      case 'centralBank':
        return this.renderCentralBankPopup(data.data as CentralBankPopupData);
      case 'commodityHub':
        return this.renderCommodityHubPopup(data.data as CommodityHubPopupData);
      case 'fireDetection':
        return renderFireDetectionPopup(data.data as FireDetectionPopupData);
      case 'iranEvent':
        return this.renderIranEventPopup(data.data as IranEventPopupData);
      case 'gpsJamming':
        return this.renderGpsJammingPopup(data.data as GpsJammingPopupData);
      case 'news':
        return this.renderNewsPopup(data.data as NewsPopupData);
      case 'displacement':
        return renderDisplacementPopup(data.data as DisplacementMarker);
      case 'crossBorder':
        return renderCrossBorderPopup(data.data as CrossBorderPoint);
      case 'radiation':
        return this.renderRadiationPopup(data.data as RadiationObservation);
      case 'reservoirLevel':
        return this.renderReservoirLevelPopup(data.data as ReservoirLevel);
      default:
        return '';
    }
  }

  private renderNewsPopup(news: NewsPopupData): string {
    const coverage = corroborationLabelHtml(news.corroboration);
    return `
      <div class="popup-header">
        <span class="popup-title">${t('components.deckgl.tooltip.news')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body"><p>${escapeHtml(news.title)}</p>${coverage ? `<p>${coverage}</p>` : ''}</div>
    `;
  }

  private renderRadiationPopup(observation: RadiationObservation): string {
    const severityClass = observation.severity === 'spike' ? 'high' : 'medium';
    const delta = `${observation.delta >= 0 ? '+' : ''}${observation.delta.toFixed(1)} ${escapeHtml(observation.unit)}`;
    const provenance = formatRadiationSources(observation);
    const confidence = formatRadiationConfidence(observation.confidence);
    const flags = [
      observation.corroborated ? t('popups.mapPopup.radiation.confirmed') : '',
      observation.conflictingSources ? t('popups.mapPopup.radiation.conflictingSources') : '',
      observation.convertedFromCpm ? t('popups.mapPopup.radiation.cpmDerived') : '',
    ].filter(Boolean).join(' · ');
    return `
      <div class="popup-header outage">
        <span class="popup-title">☢ ${escapeHtml(observation.location.toUpperCase())}</span>
        <span class="popup-badge ${severityClass}">${escapeHtml(severityLabel(observation.severity))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.mapPopup.radiation.reading')}</span>
            <span class="stat-value">${observation.value.toFixed(1)} ${escapeHtml(observation.unit)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.mapPopup.radiation.baseline')}</span>
            <span class="stat-value">${observation.baselineValue.toFixed(1)} ${escapeHtml(observation.unit)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.mapPopup.radiation.delta')}</span>
            <span class="stat-value">${delta}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.mapPopup.radiation.confidence')}</span>
            <span class="stat-value">${escapeHtml(confidence)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.mapPopup.radiation.sources')}</span>
            <span class="stat-value">${escapeHtml(provenance)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.mapPopup.radiation.sourceCount')}</span>
            <span class="stat-value">${observation.sourceCount}</span>
          </div>
        </div>
        <p class="popup-description">${escapeHtml(countryLabel(observation.country))} · z-score ${observation.zScore === null ? '—' : observation.zScore.toFixed(2)} · ${escapeHtml(observation.freshness)}${flags ? ` · ${escapeHtml(flags)}` : ''}</p>
      </div>
    `;
  }


  private renderConflictPopup(conflict: ConflictZone, relatedNews?: NewsItem[]): string {
    const severityClass = conflict.intensity === 'high' ? 'high' : conflict.intensity === 'medium' ? 'medium' : 'low';
    const intensityLabel = escapeHtml(conflict.intensity ? severityLabel(conflict.intensity) : t('popups.unknown').toLocaleUpperCase(getCurrentLanguageTag()));
    const figureStat = (label: string, figure: ConflictFigure | undefined) => figure ? `<div class="popup-stat">
            <span class="stat-label">${label}</span>
            <span class="stat-value">${escapeHtml(figure.value)}</span>
            ${conflictFigureSourceLink(figure)}
          </div>` : '';

    return `
      <div class="popup-header conflict">
        <span class="popup-title">${escapeHtml(conflict.name.toUpperCase())}</span>
        <span class="popup-badge ${severityClass}">${intensityLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.startDate')}</span>
            <span class="stat-value">${escapeHtml(conflict.startDate || t('popups.unknown'))}</span>
          </div>
          ${figureStat(t('popups.casualties'), conflict.casualties)}
          ${figureStat(t('popups.displaced'), conflict.displaced)}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(conflict.location || `${conflict.center[1]}°N, ${conflict.center[0]}°E`)}</span>
          </div>
        </div>
        ${conflict.description ? `<p class="popup-description">${escapeHtml(conflict.description)}</p>` : ''}
        ${conflict.parties && conflict.parties.length > 0 ? `
          <div class="popup-section">
            <details open>
              <summary>${t('popups.belligerents')}</summary>
              <div class="popup-section-content">
                <div class="popup-tags">
                  ${conflict.parties.map(p => `<span class="popup-tag">${escapeHtml(p)}</span>`).join('')}
                </div>
              </div>
            </details>
          </div>
        ` : ''}
        <div data-conflict-headlines>${this.renderConflictHeadlines(relatedNews)}</div>
        <div class="popup-section">
          <details class="conflict-history-details">
            <summary>📜 ${t('popups.mapPopup.historicalProfile')}</summary>
            <div class="conflict-history-content">
              <div class="popup-loading">${t('common.loading')}</div>
            </div>
          </details>
        </div>
      </div>
    `;
  }

  private renderConflictHeadlines(relatedNews: NewsItem[] = []): string {
    if (relatedNews.length === 0) return '';
    return `
      <div class="popup-section">
        <details open>
          <summary>${t('popups.relatedHeadlines')}</summary>
          <div class="popup-section-content">
            <div class="popup-news">
              ${relatedNews.slice(0, 5).map(n => {
                const publishedAt = effectivePubDateMs(n);
                const age = publishedAt ? this.getTimeAgo(new Date(publishedAt)) : '';
                return `
                <div class="popup-news-item">
                  <span class="news-source">${escapeHtml(n.source)}${age ? ` · ${escapeHtml(age)}` : ''}</span>
                  <a href="${sanitizeUrl(n.link)}" target="_blank" rel="noopener noreferrer" class="news-title">${escapeHtml(n.title)}</a>
                  ${corroborationLabelHtml(assessCorroboration(evidenceFromItem(n)))}
                </div>
              `;
              }).join('')}
            </div>
          </div>
        </details>
      </div>
    `;
  }

  /**
   * A conflict card opened before the feed loads has no headlines. Fill them in
   * when news arrives. Headlines already on screen stay put, so a link does not
   * move as the reader clicks it.
   */
  public fillConflictHeadlines(matchNews: (conflict: ConflictZone) => NewsItem[]): void {
    const section = this.popup?.querySelector<HTMLElement>('[data-conflict-headlines]');
    if (!section || section.childElementCount > 0 || !this.openConflict) return;
    const html = this.renderConflictHeadlines(matchNews(this.openConflict));
    if (!html) return;
    setTrustedHtml(section, trustedHtml(html, 'conflict headlines; every feed value is escaped in renderConflictHeadlines'));
    this.clampPopupToViewport();
  }

  private getLocalizedHotspotSubtext(subtext: string): string {
    const slug = subtext
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const key = `popups.hotspotSubtexts.${slug}`;
    const localized = t(key);
    return localized === key ? subtext : localized;
  }

  private renderHotspotPopup(hotspot: Hotspot, relatedNews?: NewsItem[]): string {
    const severityClass = hotspot.level || 'low';
    const severityText = escapeHtml(severityLabel(hotspot.level || 'low'));
    const localizedSubtext = hotspot.subtext ? this.getLocalizedHotspotSubtext(hotspot.subtext) : '';

    // Get dynamic escalation score
    const dynamicScore = getHotspotEscalation(hotspot.id);
    const change24h = getEscalationChange24h(hotspot.id);

    // Escalation score display
    const escalationColors: Record<number, string> = {
      1: getCSSColor('--semantic-normal'),
      2: getCSSColor('--semantic-normal'),
      3: getCSSColor('--semantic-elevated'),
      4: getCSSColor('--semantic-high'),
      5: getCSSColor('--semantic-critical'),
    };
    const escalationLabels: Record<number, string> = {
      1: t('popups.hotspot.levels.stable'),
      2: t('popups.hotspot.levels.watch'),
      3: t('popups.hotspot.levels.elevated'),
      4: t('popups.hotspot.levels.high'),
      5: t('popups.hotspot.levels.critical')
    };
    const trendIcons: Record<string, string> = { 'escalating': '↑', 'stable': '→', 'de-escalating': '↓' };
    const trendColors: Record<string, string> = { 'escalating': getCSSColor('--semantic-critical'), 'stable': getCSSColor('--semantic-elevated'), 'de-escalating': getCSSColor('--semantic-normal') };

    const displayScore = dynamicScore?.combinedScore ?? hotspot.escalationScore ?? 3;
    const displayScoreInt = Math.round(displayScore);
    const displayTrend = dynamicScore?.trend ?? hotspot.escalationTrend ?? 'stable';

    const escalationSection = `
      <div class="popup-section escalation-section">
        <span class="section-label">${t('popups.hotspot.escalation')}</span>
        <div class="escalation-display">
          <div class="escalation-score" style="background: ${escalationColors[displayScoreInt] || getCSSColor('--text-dim')}">
            <span class="score-value">${displayScore.toFixed(1)}/5</span>
            <span class="score-label">${escalationLabels[displayScoreInt] || t('popups.unknown')}</span>
          </div>
          <div class="escalation-trend" style="color: ${trendColors[displayTrend] || getCSSColor('--text-dim')}">
            <span class="trend-icon">${trendIcons[displayTrend] || ''}</span>
            <span class="trend-label">${escapeHtml((lookupLabel('components.strategicRisk.trends', displayTrend) ?? displayTrend).toLocaleUpperCase(getCurrentLanguageTag()))}</span>
          </div>
          ${dynamicScore?.history && dynamicScore.history.length >= 3 ? (() => {
            const vals = dynamicScore.history.slice(-20).map(h => h.score);
            const lastVal = vals[vals.length - 1] ?? 3;
            const color = lastVal >= 4 ? '#f44336' : lastVal >= 3 ? '#ff9800' : '#4caf50';
            return sparkline(vals, color, 80, 24, 'opacity:0.9');
          })() : ''}
        </div>
        ${dynamicScore ? `
          <div class="escalation-breakdown">
            <div class="breakdown-header">
              <span class="baseline-label">${t('popups.hotspot.baseline')}: ${dynamicScore.staticBaseline}/5</span>
              ${change24h ? `
                <span class="change-label ${change24h.change >= 0 ? 'rising' : 'falling'}">
                  24h: ${change24h.change >= 0 ? '+' : ''}${change24h.change}
                </span>
              ` : ''}
            </div>
            <div class="breakdown-components">
              <div class="breakdown-row">
                <span class="component-label">${t('popups.hotspot.components.news')}</span>
                <div class="component-bar-bg">
                  <div class="component-bar news" style="width: ${dynamicScore.components.newsActivity}%"></div>
                </div>
                <span class="component-value">${Math.round(dynamicScore.components.newsActivity)}</span>
              </div>
              <div class="breakdown-row">
                <span class="component-label">${t('popups.hotspot.components.cii')}</span>
                <div class="component-bar-bg">
                  <div class="component-bar cii" style="width: ${dynamicScore.components.ciiContribution}%"></div>
                </div>
                <span class="component-value">${Math.round(dynamicScore.components.ciiContribution)}</span>
              </div>
              <div class="breakdown-row">
                <span class="component-label">${t('popups.hotspot.components.geo')}</span>
                <div class="component-bar-bg">
                  <div class="component-bar geo" style="width: ${dynamicScore.components.geoConvergence}%"></div>
                </div>
                <span class="component-value">${Math.round(dynamicScore.components.geoConvergence)}</span>
              </div>
              <div class="breakdown-row">
                <span class="component-label">${t('popups.hotspot.components.military')}</span>
                <div class="component-bar-bg">
                  <div class="component-bar military" style="width: ${dynamicScore.components.militaryActivity}%"></div>
                </div>
                <span class="component-value">${Math.round(dynamicScore.components.militaryActivity)}</span>
              </div>
            </div>
          </div>
        ` : ''}
        ${hotspot.escalationIndicators && hotspot.escalationIndicators.length > 0 ? `
          <div class="escalation-indicators">
            ${hotspot.escalationIndicators.map(i => `<span class="indicator-tag">• ${escapeHtml(i)}</span>`).join('')}
          </div>
        ` : ''}
      </div>
    `;

    // Historical context section
    const historySection = hotspot.history ? `
      <div class="popup-section history-section">
        <details>
          <summary>${t('popups.historicalContext')}</summary>
          <div class="popup-section-content">
            <div class="history-content">
              ${hotspot.history.lastMajorEvent ? `
                <div class="history-event">
                  <span class="history-label">${t('popups.lastMajorEvent')}:</span>
                  <span class="history-value">${escapeHtml(hotspot.history.lastMajorEvent)} ${hotspot.history.lastMajorEventDate ? `(${escapeHtml(hotspot.history.lastMajorEventDate)})` : ''}</span>
                </div>
              ` : ''}
              ${hotspot.history.precedentDescription ? `
                <div class="history-event">
                  <span class="history-label">${t('popups.precedents')}:</span>
                  <span class="history-value">${escapeHtml(hotspot.history.precedentDescription)}</span>
                </div>
              ` : ''}
              ${hotspot.history.cyclicalRisk ? `
                <div class="history-event cyclical">
                  <span class="history-label">${t('popups.cyclicalPattern')}:</span>
                  <span class="history-value">${escapeHtml(hotspot.history.cyclicalRisk)}</span>
                </div>
              ` : ''}
            </div>
          </div>
        </details>
      </div>
    ` : '';

    // "Why it matters" section
    const whyItMattersSection = hotspot.whyItMatters ? `
      <div class="popup-section why-matters-section">
        <details>
          <summary>${t('popups.whyItMatters')}</summary>
          <div class="popup-section-content">
            <p class="why-matters-text">${escapeHtml(hotspot.whyItMatters)}</p>
          </div>
        </details>
      </div>
    ` : '';

    return `
      <div class="popup-header hotspot-popup">
        <span class="popup-title">${escapeHtml(hotspot.name.toUpperCase())}</span>
        <span class="popup-badge ${severityClass}">${severityText}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        ${localizedSubtext ? `<div class="popup-subtitle">${escapeHtml(localizedSubtext)}</div>` : ''}
        ${hotspot.description ? `<p class="popup-description">${escapeHtml(hotspot.description)}</p>` : ''}
        ${escalationSection}
        <div class="popup-stats">
          ${hotspot.location ? `
            <div class="popup-stat">
              <span class="stat-label">${t('popups.location')}</span>
              <span class="stat-value">${escapeHtml(hotspot.location)}</span>
            </div>
          ` : ''}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${escapeHtml(`${hotspot.lat.toFixed(2)}°N, ${hotspot.lon.toFixed(2)}°E`)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.status')}</span>
            <span class="stat-value">${escapeHtml(HOTSPOT_ACTIVITY_LABELS[hotspot.activity ?? 'monitoring']())}</span>
          </div>
        </div>
        ${whyItMattersSection}
        ${historySection}
        ${hotspot.agencies && hotspot.agencies.length > 0 ? `
          <div class="popup-section">
            <details open>
              <summary>${t('popups.keyEntities')}</summary>
              <div class="popup-section-content">
                <div class="popup-tags">
                  ${hotspot.agencies.map(a => `<span class="popup-tag">${escapeHtml(a)}</span>`).join('')}
                </div>
              </div>
            </details>
          </div>
        ` : ''}
        ${relatedNews && relatedNews.length > 0 ? `
          <div class="popup-section">
            <details>
              <summary>${t('popups.relatedHeadlines')}</summary>
              <div class="popup-section-content">
                <div class="popup-news">
                  ${relatedNews.slice(0, 5).map(n => `
                    <div class="popup-news-item">
                      <span class="news-source">${escapeHtml(n.source)}</span>
                      <a href="${sanitizeUrl(n.link)}" target="_blank" rel="noopener noreferrer" class="news-title">${escapeHtml(n.title)}</a>
                      ${corroborationLabelHtml(assessCorroboration(evidenceFromItem(n)))}
                    </div>
                  `).join('')}
                </div>
              </div>
            </details>
          </div>
        ` : ''}
        <div class="hotspot-gdelt-context" data-hotspot-id="${escapeHtml(hotspot.id)}">
          <div class="hotspot-gdelt-header">${t('popups.liveIntel')}</div>
          <div class="hotspot-gdelt-loading">${t('popups.loadingNews')}</div>
        </div>
      </div>
    `;
  }

  public async loadHotspotGdeltContext(hotspot: Hotspot): Promise<void> {
    if (!this.popup) return;

    const container = this.popup.querySelector('.hotspot-gdelt-context');
    if (!container) return;

    try {
      const articles = await fetchHotspotContext(hotspot);

      if (!this.popup || !container.isConnected) return;

      if (articles.length === 0) {
        setTrustedHtml(container, trustedHtml(`
          <div class="hotspot-gdelt-header">${t('popups.liveIntel')}</div>
          <div class="hotspot-gdelt-loading">${t('popups.noCoverage')}</div>
        `, "legacy direct innerHTML migration"));
        return;
      }

      setTrustedHtml(container, trustedHtml(`
        <div class="hotspot-gdelt-header">${t('popups.liveIntel')}</div>
        <div class="hotspot-gdelt-articles">
          ${articles.slice(0, 5).map(article => this.renderGdeltArticle(article)).join('')}
        </div>
      `, "legacy direct innerHTML migration"));
    } catch (error) {
      if (container.isConnected) {
        setTrustedHtml(container, trustedHtml(`
          <div class="hotspot-gdelt-header">${t('popups.liveIntel')}</div>
          <div class="hotspot-gdelt-loading">${t('common.error')}</div>
        `, "legacy direct innerHTML migration"));
      }
    }
  }

  public loadConflictHistory(conflict: ConflictZone): void {
    if (!this.popup) return;
    const details = this.popup.querySelector<HTMLDetailsElement>('.conflict-history-details');
    const content = this.popup.querySelector('.conflict-history-content');
    if (!details || !content) return;

    let loaded = false;

    const onToggle = async () => {
      if (!details.open || loaded) return;
      loaded = true;

      try {
        const { fetchUcdpEvents, deriveConflictHistory } = await import('@/services/conflict');
        const resp = await fetchUcdpEvents();

        if (!this.popup || !content.isConnected) return;

        const { conflictSince, recordedFatalities } = deriveConflictHistory(conflict, resp.data);

        const rows = [
          conflictSince
            ? `<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.history.conflictSince')}</span><span class="stat-value">${escapeHtml(conflictSince)}</span></div>`
            : '',
          conflict.peaceAgreements?.length
            ? `<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.history.peaceAgreements')}</span><span class="stat-value">${conflict.peaceAgreements.map(escapeHtml).join('<br>')}</span></div>`
            : '',
          recordedFatalities > 0
            ? `<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.history.recordedFatalities')}</span><span class="stat-value">~${recordedFatalities.toLocaleString(getLocale())}</span></div>`
            : '',
        ].filter(Boolean).join('');

        setTrustedHtml(
          content,
          trustedHtml(
            rows || `<div class="popup-loading">No historical data available.</div>`,
            'legacy direct innerHTML migration'
          )
        );
      } catch {
        if (content.isConnected) {
          setTrustedHtml(
            content,
            trustedHtml(`<div class="popup-loading">Could not load history.</div>`, 'legacy direct innerHTML migration')
          );
        }
      }
    };

    details.addEventListener('toggle', onToggle, { once: true });
  }

  public async loadWingbitsLiveFlight(hexCode: string): Promise<void> {
    if (!this.popup) return;

    const section = this.popup.querySelector('.wingbits-live-section');
    if (!section) return;

    try {
      const live = await getWingbitsLiveFlight(hexCode);

      if (!this.popup || !section.isConnected) return;

      if (!live) {
        setTrustedHtml(section, trustedHtml('', "legacy direct innerHTML migration"));
        return;
      }

      const parts: string[] = [];
      let photoHtml = '';

      // Photo — built separately so it renders at the bottom after route/times/stats
      if (live.photoUrl) {
        const photoSrc = sanitizeUrl(live.photoUrl);
        if (photoSrc) {
          const photoLink = live.photoLink ? sanitizeUrl(live.photoLink) : '#';
          const credit = live.photoCredit ? `<span class="flight-photo-credit">\u00a9 ${escapeHtml(live.photoCredit)}</span>` : '';
          photoHtml = `<div class="flight-photo"><a href="${photoLink}" target="_blank" rel="noopener"><img src="${photoSrc}" alt="${escapeHtml(live.callsign)}" loading="lazy" decoding="async" style="width:100%;border-radius:4px;display:block"></a>${credit}</div>`;
        }
      }

      // IATA callsign + airline name header
      if (live.callsignIata) {
        const name = live.airlineName ? ` <span style="font-size:calc(12px * var(--wm-panel-effective-scale, 1));opacity:0.6;font-weight:400">${escapeHtml(live.airlineName)}</span>` : '';
        parts.push(`<div style="font-weight:700;font-size:calc(15px * var(--wm-panel-effective-scale, 1));margin:4px 0">${escapeHtml(live.callsignIata)}${name}</div>`);
      }

      // Route (FROM → TO)
      if (live.depIata && live.arrIata) {
        const terminal = live.arrTerminal ? `<span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));opacity:0.5;margin-left:4px">T${escapeHtml(live.arrTerminal)}</span>` : '';
        const duration = live.flightDurationMin ? `<span style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));opacity:0.6">${Math.floor(live.flightDurationMin / 60)}h${live.flightDurationMin % 60 > 0 ? ` ${live.flightDurationMin % 60}m` : ''}</span>` : '';
        parts.push(`
          <div class="flight-route" style="display:flex;align-items:center;gap:6px;margin:8px 0 4px;font-weight:700;font-size:calc(18px * var(--wm-panel-effective-scale, 1))">
            <span>${escapeHtml(live.depIata)}</span>
            <span style="font-size:calc(12px * var(--wm-panel-effective-scale, 1));opacity:0.4;font-weight:400">&#9992;</span>
            <span>${escapeHtml(live.arrIata)}${terminal}</span>
            <span style="flex:1;text-align:right">${duration}</span>
          </div>`);

        const depSched = fmtUtcTime(live.depTimeUtc);
        const arrSched = fmtUtcTime(live.arrTimeUtc);
        const depEst = fmtUtcTime(live.depEstimatedUtc);
        const arrEst = fmtUtcTime(live.arrEstimatedUtc);
        const hasDelay = live.depDelayedMin !== 0 || live.arrDelayedMin !== 0;

        parts.push(`
          <div class="flight-times" style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));display:grid;grid-template-columns:1fr auto 1fr;gap:2px 8px;margin-bottom:6px;opacity:0.85">
            <span style="opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));text-transform:uppercase">${t('popups.mapPopup.flight.departure')}</span>
            <span></span>
            <span style="opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));text-transform:uppercase;text-align:right">${t('popups.mapPopup.flight.arrival')}</span>
            <span style="opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1))">${t('popups.flight.scheduled') || 'Sched'}</span><span></span><span style="opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));text-align:right">${t('popups.flight.scheduled') || 'Sched'}</span>
            <span>${depSched}</span><span style="opacity:0.3;text-align:center">\u2194</span><span style="text-align:right">${arrSched}</span>
            ${hasDelay ? `
            <span style="opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1))">${t('popups.flight.estimated') || 'Est'}</span><span></span><span style="opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));text-align:right">${t('popups.flight.estimated') || 'Est'}</span>
            <span>${depEst}${fmtDelayMin(live.depDelayedMin)}</span><span style="opacity:0.3;text-align:center">\u2194</span><span style="text-align:right">${arrEst}${fmtDelayMin(live.arrDelayedMin)}</span>` : ''}
          </div>`);

        // Book this route CTA
        const today = new Date();
        const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
        const bookUrl = sanitizeUrl(`https://www.google.com/travel/flights/search?q=Flights+from+${encodeURIComponent(live.depIata)}+to+${encodeURIComponent(live.arrIata)}+on+${encodeURIComponent(todayStr)}`);
        parts.push(`<a href="${bookUrl}" target="_blank" rel="noopener" style="display:block;margin-top:8px;padding:7px 12px;background:rgba(68,255,136,.06);border:1px solid rgba(68,255,136,.18);border-radius:6px;color:var(--green,#44ff88);text-decoration:none;font-size:calc(12px * var(--wm-panel-effective-scale, 1));text-align:center">${t('popups.mapPopup.flight.bookRoute')} &rarr;</a>`);
      }

      // Enrichment stats row
      const rows: string[] = [];
      if (live.registration) rows.push(`<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.flight.registration')}</span><span class="stat-value">${escapeHtml(live.registration)}</span></div>`);
      if (live.model) rows.push(`<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.flight.model')}</span><span class="stat-value">${escapeHtml(live.model)}</span></div>`);
      if (live.operator) rows.push(`<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.flight.operator')}</span><span class="stat-value">${escapeHtml(live.operator)}</span></div>`);
      if (live.verticalRate !== 0) rows.push(`<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.flight.climb')}</span><span class="stat-value">${live.verticalRate > 0 ? '+' : ''}${Math.round(live.verticalRate)} fpm</span></div>`);

      if (parts.length === 0 && rows.length === 0 && !photoHtml) {
        setTrustedHtml(section, trustedHtml('', "legacy direct innerHTML migration"));
        return;
      }

      const statsHtml = rows.length > 0 ? `<div class="popup-stats">${rows.join('')}</div>` : '';
      setTrustedHtml(section, trustedHtml(`
        <div class="popup-section-label" style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));opacity:0.5;text-transform:uppercase;letter-spacing:.05em;margin-top:8px">${t('popups.mapPopup.flight.liveData')}</div>
        ${parts.join('')}
        ${statsHtml}
        ${photoHtml}
      `, "legacy direct innerHTML migration"));
      // Clamp for text content immediately, then re-clamp once the photo is sized.
      this.clampPopupToViewport();
      if (photoHtml) {
        const img = section.querySelector<HTMLImageElement>('img');
        if (img && !img.complete) {
          img.addEventListener('load', () => { this.clampPopupToViewport(); }, { once: true });
          img.addEventListener('error', () => { this.clampPopupToViewport(); }, { once: true });
        }
      }
    } catch {
      if (section.isConnected) {
        setTrustedHtml(section, trustedHtml('', "legacy direct innerHTML migration"));
      }
    }
  }

  private renderGdeltArticle(article: GdeltArticle): string {
    const domain = article.source || extractDomain(article.url);
    const timeAgo = formatArticleDate(article.date);

    return `
      <a href="${sanitizeUrl(article.url)}" target="_blank" rel="noopener" class="hotspot-gdelt-article">
        <div class="article-meta">
          <span>${escapeHtml(domain)}</span>
          <span>${escapeHtml(timeAgo)}</span>
        </div>
        <div class="article-title">${escapeHtml(article.title)}</div>
      </a>
    `;
  }

  private renderEarthquakePopup(earthquake: Earthquake): string {
    const severity = earthquake.magnitude >= 6 ? 'high' : earthquake.magnitude >= 5 ? 'medium' : 'low';
    const severityText = earthquake.magnitude >= 6 ? t('popups.earthquake.levels.major') : earthquake.magnitude >= 5 ? t('popups.earthquake.levels.moderate') : t('popups.earthquake.levels.minor');

    const timeAgo = this.getTimeAgo(new Date(earthquake.occurredAt));
    const [sourceName, sourceLinkLabel] = earthquake.source === 'nrcan' ? ['Earthquakes Canada', t('popups.viewNRCan')]
      : earthquake.source === 'emsc' ? ['EMSC', t('popups.viewEMSC')]
        : ['USGS', t('popups.viewUSGS')];

    return `
      <div class="popup-header earthquake">
        <span class="popup-title magnitude">M${earthquake.magnitude.toFixed(1)}</span>
        <span class="popup-badge ${severity}">${severityText}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <p class="popup-location" title="${escapeHtml(earthquake.place)}">${escapeHtml(localizeRelativePlace(earthquake.place))}</p>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.depth')}</span>
            <span class="stat-value">${earthquake.depthKm.toFixed(1)} km</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${(earthquake.location?.latitude ?? 0).toFixed(2)}°, ${(earthquake.location?.longitude ?? 0).toFixed(2)}°</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.time')}</span>
            <span class="stat-value">${timeAgo}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.source')}</span>
            <span class="stat-value">${sourceName}</span>
          </div>
        </div>
        <a href="${sanitizeUrl(earthquake.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="popup-link">${sourceLinkLabel} →</a>
      </div>
    `;
  }

  private getTimeAgo(date: Date): string {
    const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
    if (seconds < 60) return t('popups.timeAgo.s', { count: seconds });
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return t('popups.timeAgo.m', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('popups.timeAgo.h', { count: hours });
    const days = Math.floor(hours / 24);
    return t('popups.timeAgo.d', { count: days });
  }

  /** Details for the group member a list button names, or null for a stale index. */
  private renderGroupMember(data: PopupData, member: HTMLButtonElement): string | null {
    const raw = data.type === 'weatherGroup' ? member.dataset.weatherIndex : member.dataset.vesselIndex;
    const index = Number(raw);
    if (raw === undefined || !Number.isInteger(index) || index < 0) return null;
    if (data.type === 'weatherGroup') {
      const alert = (data.data as WeatherGroupPopupData).alerts[index];
      return alert ? this.renderWeatherPopup(alert, true) : null;
    }
    const vessel = (data.data as MilitaryVesselCluster).vessels[index];
    return vessel ? this.renderMilitaryVesselPopup(vessel, true) : null;
  }

  private renderWeatherGroupPopup(group: WeatherGroupPopupData): string {
    // Most severe first (groupWeatherAlertsByPoint), so the lead alert sets the header.
    const severityClass = escapeHtml((group.alerts[0]?.severity ?? 'unknown').toLowerCase());
    // Badge tones that have colours; the weather severity names have none.
    const tone = (severity: string | undefined) => (
      severity === 'Extreme' ? 'critical' : severity === 'Severe' ? 'high' : severity === 'Moderate' ? 'elevated' : 'low'
    );
    const items = group.alerts.map((alert, index) => {
      const itemSeverity = tone(alert.severity);
      const area = alert.areaDesc ? ` · ${escapeHtml(alert.areaDesc)}` : '';
      return `<button type="button" class="cluster-weather-item" data-weather-index="${index}"><span class="popup-badge ${itemSeverity}">${escapeHtml(severityLabel(alert.severity))}</span> ${escapeHtml(weatherEventLabel(alert.event))}${area}</button>`;
    }).join('');
    return `
      <div class="popup-header weather ${severityClass}">
        <span class="popup-title weather-group-title">${escapeHtml(t('components.deckgl.layers.weatherAlerts'))}</span>
        <span class="popup-badge ${tone(group.alerts[0]?.severity)}">${group.alerts.length}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="cluster-weather-list">${items}</div>
      </div>
    `;
  }

  private renderWeatherPopup(alert: WeatherAlert, fromGroup = false): string {
    const severityClass = escapeHtml(alert.severity.toLowerCase());
    const expiresIn = this.getTimeUntil(alert.expires);
    const onset = new Date(alert.onset).getTime();
    const expiry = new Date(alert.expires).getTime();
    const marine = alert.productKind === 'sea-area-bulletin' || alert.productKind === 'coastal-bulletin';
    // Some feeds (WMO SWIC) send the headline again as the description.
    const plain = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const showDescription = plain(alert.description) !== '' && plain(alert.description) !== plain(alert.headline);
    let validity = '';
    if (marine && Number.isFinite(onset) && Number.isFinite(expiry) && expiry > onset) {
      const now = Date.now();
      const state = now < onset ? 'upcomingForecast' : now < expiry ? 'currentForecast' : 'expiredForecast';
      const start = new Date(onset).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      const end = new Date(expiry).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      validity = `<p class="popup-description"><strong>${t(`popups.${state}`)}</strong><br>${t('popups.validFrom')}: ${start}<br>${t('popups.validUntil')}: ${end}</p>`;
    }

    return `
      <div class="popup-header weather ${severityClass}">
        <span class="popup-title" data-event="${escapeHtml(alert.event)}">${escapeHtml(weatherEventLabel(alert.event, { upper: true }))}</span>
        <span class="popup-badge ${severityClass}">${escapeHtml(severityLabel(alert.severity))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        ${fromGroup ? `<button type="button" class="popup-back">← ${t('popups.militaryCluster.backToGroup')}</button>` : ''}
        ${alert.headline ? `<p class="popup-headline">${escapeHtml(alert.headline)}</p>` : ''}
        ${validity}
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.area')}</span>
            <span class="stat-value">${escapeHtml(alert.areaDesc)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.expires')}</span>
            <span class="stat-value">${expiresIn}</span>
          </div>
        </div>
        ${showDescription ? `<p class="popup-description">${escapeHtml(alert.description.slice(0, 300))}${alert.description.length > 300 ? '...' : ''}</p>` : ''}
        ${this.renderWeatherProvenance(alert)}
      </div>
    `;
  }

  /** Issuing authority and an http(s)-only source link for an official alert. */
  private renderWeatherProvenance(alert: WeatherAlert): string {
    const authority = alert.issuedBy?.trim() || (alert.source ? WEATHER_SOURCE_AUTHORITY[alert.source.toLowerCase()] : undefined);
    const link = weatherSourceUrl(alert.sourceUrl) ?? weatherSourceUrl(alert.id);
    if (!authority && !link) return '';
    const authorityRow = authority
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.issuedBy')}</span><span class="stat-value" data-source="${escapeHtml(alert.source ?? '')}">${escapeHtml(authority)}</span></div>`
      : '';
    const linkRow = link
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.source')}</span><span class="stat-value"><a class="popup-link popup-source-link" href="${escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.host)}</a></span></div>`
      : '';
    return `<div class="popup-stats popup-provenance">${authorityRow}${linkRow}</div>`;
  }

  private getTimeUntil(date: Date | string): string {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '—';
    const ms = d.getTime() - Date.now();
    if (ms <= 0) return t('popups.expired');
    const hours = Math.floor(ms / (1000 * 60 * 60));
    if (hours < 1) return `${Math.floor(ms / (1000 * 60))}${t('popups.timeUnits.m')}`;
    if (hours < 24) return `${hours}${t('popups.timeUnits.h')}`;
    return `${Math.floor(hours / 24)}${t('popups.timeUnits.d')}`;
  }

  private renderBasePopup(base: MilitaryBase): string {
    const typeLabels: Record<string, string> = {
      'us-nato': t('popups.base.types.us-nato'),
      'china': t('popups.base.types.china'),
      'russia': t('popups.base.types.russia'),
    };
    const typeColors: Record<string, string> = {
      'us-nato': 'elevated',
      'china': 'high',
      'russia': 'high',
    };

    const enriched = base as MilitaryBase & { kind?: string; catAirforce?: boolean; catNaval?: boolean; catNuclear?: boolean; catSpace?: boolean; catTraining?: boolean };
    const categories: string[] = [];
    if (enriched.catAirforce) categories.push(t('popups.mapPopup.base.airForce'));
    if (enriched.catNaval) categories.push(t('popups.mapPopup.base.naval'));
    if (enriched.catNuclear) categories.push(t('popups.mapPopup.base.nuclear'));
    if (enriched.catSpace) categories.push(t('popups.mapPopup.base.space'));
    if (enriched.catTraining) categories.push(t('popups.mapPopup.base.training'));

    return `
      <div class="popup-header base">
        <span class="popup-title">${escapeHtml(base.name.toUpperCase())}</span>
        <span class="popup-badge ${typeColors[base.type] || 'low'}">${escapeHtml(typeLabels[base.type] || base.type.toUpperCase())}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        ${base.description ? `<p class="popup-description">${escapeHtml(base.description)}</p>` : ''}
        ${enriched.kind ? `<p class="popup-description" style="opacity:0.7;margin-top:2px">${escapeHtml(enriched.kind.replace(/_/g, ' '))}</p>` : ''}
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${escapeHtml(typeLabels[base.type] || base.type)}</span>
          </div>
          ${base.arm ? `<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.base.branch')}</span><span class="stat-value">${escapeHtml(base.arm)}</span></div>` : ''}
          ${base.country ? `<div class="popup-stat"><span class="stat-label">${t('popups.country')}</span><span class="stat-value">${escapeHtml(countryLabel(base.country))}</span></div>` : ''}
          ${categories.length > 0 ? `<div class="popup-stat"><span class="stat-label">${t('popups.mapPopup.base.categories')}</span><span class="stat-value">${escapeHtml(categories.join(', '))}</span></div>` : ''}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${base.lat.toFixed(2)}°, ${base.lon.toFixed(2)}°</span>
          </div>
        </div>
      </div>
    `;
  }

  private renderWaterwayPopup(waterway: StrategicWaterway): string {
    const cp = this.chokepointData?.chokepoints?.find(
      c => c.id === waterway.chokepointId,
    );
    // Chart is lazy-loaded via GetChokepointHistory on popup mount. Render the
    // section only when the chokepoint is known AND upstream flagged data
    // available — a zero-state fill (partial portwatch) means the per-id
    // history key is also empty, so there's nothing to fetch.
    const hasChart = !!cp && cp.transitSummary?.dataAvailable !== false;
    const isPro = hasPremiumAccess(getAuthState());
    const sectors = CHOKEPOINT_HS2_SECTORS[waterway.chokepointId];

    // Sector mix: only show the compact SVG ring for free users (PRO users get the full HS2RingChart below)
    const sectorSection = (sectors && !isPro)
      ? `<div class="popup-section-title" style="margin-top:10px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));text-transform:uppercase;opacity:.6;letter-spacing:.06em">${t('popups.mapPopup.waterway.tradeSectorMix')}</div>
         ${renderSectorRing(sectors)}`
      : '';

    // Transit chart is PRO-gated (real-time PortWatch data)
    let chartSection = '';
    if (hasChart) {
      if (isPro) {
        chartSection = `<div data-transit-chart="${escapeHtml(waterway.name)}" data-transit-chart-id="${escapeHtml(cp?.id ?? '')}" style="margin-top:10px;min-height:200px;display:flex;align-items:center;justify-content:center;color:var(--text-dim,#888);font-size:calc(12px * var(--wm-panel-effective-scale, 1))">${t('components.supplyChain.loadingHistory') || 'Loading transit history\u2026'}</div>`;
      } else {
        chartSection = `
          <div class="sector-pro-gate" data-gate="chokepoint-transit-chart" style="position:relative;overflow:hidden;border-radius:6px;margin-top:10px;min-height:120px;background:var(--surface-elevated, #111)">
            <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:4px">
              <span style="font-size:calc(16px * var(--wm-panel-effective-scale, 1))">🔒</span>
              <span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));font-weight:600;opacity:.8">PRO</span>
              <span style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));opacity:.5">${t('popups.mapPopup.waterway.transitHistory')}</span>
            </div>
          </div>`;
      }
    }

    // Sector exposure ring is PRO-gated (canvas donut with legend)
    let ringSection = '';
    if (sectors) {
      if (isPro) {
        ringSection = `
          <div class="popup-section-title" style="margin-top:10px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));text-transform:uppercase;opacity:.6;letter-spacing:.06em">${t('popups.mapPopup.waterway.sectorExposure')}</div>
          <div data-hs2-ring="${escapeHtml(waterway.chokepointId)}" class="popup-hs2-ring-container"></div>`;
      } else {
        ringSection = `
          <div class="sector-pro-gate" data-gate="chokepoint-sector-ring" style="position:relative;overflow:hidden;border-radius:6px;margin-top:10px;min-height:80px;background:var(--surface-elevated, #111)">
            <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:4px">
              <span style="font-size:calc(16px * var(--wm-panel-effective-scale, 1))">🔒</span>
              <span style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));font-weight:600;opacity:.8">PRO</span>
              <span style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));opacity:.5">${t('popups.mapPopup.waterway.sectorBreakdown')}</span>
            </div>
          </div>`;
      }
    }

    return `
      <div class="popup-header waterway">
        <span class="popup-title">${escapeHtml(waterway.name)}</span>
        <span class="popup-badge elevated">${t('popups.strategic')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        ${waterway.description ? `<p class="popup-description">${escapeHtml(waterway.description)}</p>` : ''}
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${waterway.lat.toFixed(2)}°, ${waterway.lon.toFixed(2)}°</span>
          </div>
        </div>
        ${sectorSection}
        ${ringSection}
        ${chartSection}
      </div>
    `;
  }

  private renderAisPopup(event: AisDisruptionEvent): string {
    const severityClass = escapeHtml(event.severity);
    const severityText = escapeHtml(severityLabel(event.severity));
    const typeLabel = event.type === 'gap_spike' ? t('popups.aisGapSpike') : t('popups.chokepointCongestion');
    const changeLabel = event.type === 'gap_spike' ? t('popups.darkening') : t('popups.density');
    const countLabel = event.type === 'gap_spike' ? t('popups.darkShips') : t('popups.vesselCount');
    const countValue = event.type === 'gap_spike'
      ? event.darkShips?.toString() || '—'
      : event.vesselCount?.toString() || '—';

    return `
      <div class="popup-header ais">
        <span class="popup-title">${escapeHtml(event.name.toUpperCase())}</span>
        <span class="popup-badge ${severityClass}">${severityText}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${typeLabel}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${changeLabel}</span>
            <span class="stat-value">${event.changePct}% ↑</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${countLabel}</span>
            <span class="stat-value">${countValue}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.window')}</span>
            <span class="stat-value">${event.windowHours}H</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.region')}</span>
            <span class="stat-value">${escapeHtml(event.region || `${event.lat.toFixed(2)}°, ${event.lon.toFixed(2)}°`)}</span>
          </div>
        </div>
        <p class="popup-description">${escapeHtml(event.description)}</p>
      </div>
    `;
  }

  private renderProtestPopup(event: SocialUnrestEvent): string {
    const mediaSignal = event.sourceType === 'gdelt';
    const severityClass = escapeHtml(event.severity);
    const severityText = escapeHtml(severityLabel(event.severity));
    const eventTypeLabel = mediaSignal ? t('popups.protest.mediaSignal') : escapeHtml(statusLabel(event.eventType.replace(/_/g, ' ')));
    const icon = event.eventType === 'riot' ? '🔥' : event.eventType === 'strike' ? '✊' : '📢';
    // Every unrest row comes from GDELT, whatever its sourceType enum says.
    const sourceLabel = t('popups.protest.gdelt');
    const validatedBadge = !mediaSignal && event.validated ? `<span class="popup-badge verified">${t('popups.verified')}</span>` : '';
    const fatalitiesSection = event.fatalities
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.fatalities')}</span><span class="stat-value alert">${event.fatalities}</span></div>`
      : '';
    const actorsSection = event.actors?.length
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.actors')}</span><span class="stat-value">${event.actors.map(a => escapeHtml(a)).join(', ')}</span></div>`
      : '';
    const sourceLinks = renderPopupSourceLinks(event.sourceUrls, { label: t(mediaSignal ? 'popups.protest.relatedArticle' : 'popups.source') });
    const tagsSection = event.tags?.length
      ? `<div class="popup-tags">${event.tags.map(t => `<span class="popup-tag">${escapeHtml(t)}</span>`).join('')}</div>`
      : '';
    const relatedHotspots = event.relatedHotspots?.length
      ? `<div class="popup-related">${t('popups.near')}: ${event.relatedHotspots.map(h => escapeHtml(h)).join(', ')}</div>`
      : '';

    return `
      <div class="popup-header protest ${severityClass}">
        <span class="popup-icon">${icon}</span>
        <span class="popup-title">${eventTypeLabel}</span>
        ${mediaSignal ? '' : `<span class="popup-badge ${severityClass}">${severityText}</span>`}
        ${validatedBadge}
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${event.city && !isSameLocation(event.city, event.country) ? `${escapeHtml(event.city)}, ` : ''}${escapeHtml(countryLabel(event.country))}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.time')}</span>
            <span class="stat-value">${event.time.toLocaleDateString(getLocale())}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.source')}</span>
            <span class="stat-value">${sourceLabel}</span>
          </div>
          ${fatalitiesSection}
          ${actorsSection}
        </div>
        ${this.renderProtestTitle(event, mediaSignal)}
        ${mediaSignal ? `<p class="popup-description">${t('popups.protest.mediaSignalDetail')}</p>` : ''}
        ${mediaSignal && sourceLinks ? `<div class="popup-source-label">${t('popups.protest.relatedArticle')}</div>` : ''}
        ${sourceLinks}
        ${tagsSection}
        ${relatedHotspots}
        ${this.renderReservoirSiteContext(event.lat, event.lon, event.title)}
      </div>
    `;
  }

  private renderProtestTitle(event: SocialUnrestEvent, mediaSignal: boolean): string {
    if (!event.title) return '';
    if (mediaSignal) {
      // GDELT seed titles are "<place> (<n> reports)"; country-level hits carry
      // the country name as both place and city, hence "Canada, Canada".
      const parsed = parseGdeltReportTitle(event.title);
      if (parsed) {
        const place = isSameLocation(parsed.place, event.country) ? countryLabel(event.country) : parsed.place;
        return `<p class="popup-description">${escapeHtml(t('popups.mapPopup.placeReports', { place, count: parsed.count }))}</p>`;
      }
      return `<p class="popup-description">${escapeHtml(event.title)}</p>`;
    }
    return `<p class="popup-description">${escapeHtml(event.title)}</p>`;
  }

  private renderProtestClusterPopup(data: ProtestClusterData): string {
    const totalCount = data.count ?? data.items.length;
    const riots = data.riotCount ?? data.items.filter(e => e.eventType === 'riot').length;
    const highSeverity = data.highSeverityCount ?? data.items.filter(e => e.severity === 'high').length;
    const verified = data.verifiedCount ?? data.items.filter(e => e.validated).length;
    const totalFatalities = data.totalFatalities ?? data.items.reduce((sum, e) => sum + (e.fatalities || 0), 0);

    const sortedItems = [...data.items].sort((a, b) => {
      const severityOrder: Record<string, number> = { high: 0, medium: 1, low: 2 };
      const typeOrder: Record<string, number> = { riot: 0, civil_unrest: 1, strike: 2, demonstration: 3, protest: 4 };
      const sevDiff = (severityOrder[a.severity] ?? 3) - (severityOrder[b.severity] ?? 3);
      if (sevDiff !== 0) return sevDiff;
      return (typeOrder[a.eventType] ?? 5) - (typeOrder[b.eventType] ?? 5);
    });

    const listItems = sortedItems.slice(0, 10).map(event => {
      const mediaSignal = event.sourceType === 'gdelt';
      const icon = event.eventType === 'riot' ? '🔥' : event.eventType === 'strike' ? '✊' : '📢';
      const sevClass = event.severity;
      const dateStr = event.time.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
      const city = event.city ? escapeHtml(event.city) : '';
      const title = event.title ? `: ${escapeHtml(event.title.slice(0, 40))}${event.title.length > 40 ? '...' : ''}` : '';
      const sourceUrl = event.sourceUrls?.find(url => sanitizeUrl(url));
      const sourceLink = sourceUrl
        ? ` <a class="popup-link cluster-source-link" href="${sanitizeUrl(sourceUrl)}" target="_blank" rel="noopener noreferrer nofollow">${t(mediaSignal ? 'popups.protest.relatedArticle' : 'popups.source')} →</a>`
        : '';
      return `<li class="cluster-item ${sevClass}">${icon} ${dateStr}${city ? ` • ${city}` : ''}${title}${mediaSignal ? ` • ${t('popups.protest.mediaSignal')}` : ''}${sourceLink}</li>`;
    }).join('');

    const renderedCount = Math.min(10, data.items.length);
    const remainingCount = Math.max(0, totalCount - renderedCount);
    const moreCount = remainingCount > 0 ? `<li class="cluster-more">+${remainingCount} ${t('popups.protest.records')}</li>` : '';
    const headerClass = highSeverity > 0 ? 'high' : riots > 0 ? 'medium' : 'low';

    return `
      <div class="popup-header protest ${headerClass} cluster">
        <span class="popup-title">📢 ${escapeHtml(countryLabel(data.country))}</span>
        <span class="popup-badge">${totalCount} ${t('popups.protest.records').toLocaleUpperCase(getCurrentLanguageTag())}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body cluster-popup">
        <div class="cluster-summary">
          ${riots ? `<span class="summary-item riot">🔥 ${riots} ${t('popups.protest.riots')}</span>` : ''}
          ${highSeverity ? `<span class="summary-item high">⚠️ ${highSeverity} ${t('popups.protest.highSeverity')}</span>` : ''}
          ${verified ? `<span class="summary-item verified">✓ ${verified} ${t('popups.verified')}</span>` : ''}
          ${totalFatalities > 0 ? `<span class="summary-item fatalities">💀 ${totalFatalities} ${t('popups.fatalities')}</span>` : ''}
        </div>
        <ul class="cluster-list">${listItems}${moreCount}</ul>
        ${data.sampled ? `<p class="popup-more">${t('popups.sampledList', { count: data.items.length })}</p>` : ''}
      </div>
    `;
  }

  private renderFlightPopup(delay: AirportDelayAlert): string {
    const severityClass = escapeHtml(delay.severity);
    // #3707: render 'unknown' as a neutral "No data" badge so users don't
    // read it as "healthy / normal". All other severities keep raw label.
    const severityText = delay.severity === 'unknown'
      ? t('popups.mapPopup.noData')
      : escapeHtml(severityLabel(delay.severity));
    const delayTypeLabels: Record<string, string> = {
      'ground_stop': t('popups.flight.groundStop'),
      'ground_delay': t('popups.flight.groundDelay'),
      'departure_delay': t('popups.flight.departureDelay'),
      'arrival_delay': t('popups.flight.arrivalDelay'),
      'general': t('popups.flight.delaysReported'),
      'closure': t('popups.flight.closure'),
    };
    // #3707: when severity is 'unknown' we have no delay-type signal either.
    // A normal row carries delayType 'general', which would title it "delays
    // reported". A NOTAM-sourced normal row knows only that the airport is open.
    const delayTypeLabel = delay.severity === 'unknown'
      ? t('popups.mapPopup.coverageUnavailable')
      : delay.severity === 'normal'
        ? (delay.source === 'notam' ? t('popups.flight.open') : t('popups.flight.normalOperations'))
        : (delayTypeLabels[delay.delayType] || t('popups.flight.delays'));
    const icon = delay.severity === 'unknown'
      ? '❔'
      : delay.delayType === 'closure' ? '🚫'
      : delay.delayType === 'ground_stop' ? '🛑'
      : delay.severity === 'severe' ? '✈️'
      : '🛫';
    const sourceLabels: Record<string, string> = {
      'faa': t('popups.flight.sources.faa'),
      'eurocontrol': t('popups.flight.sources.eurocontrol'),
      'computed': t('popups.flight.sources.computed'),
      'aviationstack': t('popups.flight.sources.aviationstack'),
      'notam': t('popups.flight.sources.notam'),
      'unspecified': '—',
    };
    const sourceLabel = sourceLabels[delay.source] || escapeHtml(delay.source);
    const regionLabels: Record<string, string> = {
      'americas': t('popups.flight.regions.americas'),
      'europe': t('popups.flight.regions.europe'),
      'apac': t('popups.flight.regions.apac'),
      'mena': t('popups.flight.regions.mena'),
      'africa': t('popups.flight.regions.africa'),
    };
    const regionLabel = regionLabels[delay.region] || escapeHtml(delay.region);

    const avgDelaySection = delay.avgDelayMinutes > 0
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.flight.avgDelay')}</span><span class="stat-value alert">+${delay.avgDelayMinutes} ${t('popups.timeUnits.m')}</span></div>`
      : '';
    const reasonSection = delay.reason
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.reason')}</span><span class="stat-value">${escapeHtml(delay.reason)}</span></div>`
      : '';
    const cancelledSection = delay.cancelledFlights
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.flight.cancelled')}</span><span class="stat-value alert">${delay.cancelledFlights} ${t('popups.events')}</span></div>`
      : '';

    return `
      <div class="popup-header flight ${severityClass}">
        <span class="popup-icon">${icon}</span>
        <span class="popup-title">${escapeHtml(delay.iata)} - ${delayTypeLabel}</span>
        <span class="popup-badge ${severityClass}">${severityText}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(delay.name)}</div>
        <div class="popup-location">${escapeHtml(delay.city)}, ${escapeHtml(countryLabel(delay.country))}</div>
        <div class="popup-stats">
          ${avgDelaySection}
          ${reasonSection}
          ${cancelledSection}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.region')}</span>
            <span class="stat-value">${regionLabel}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.source')}</span>
            <span class="stat-value">${sourceLabel}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.updated')}</span>
            <span class="stat-value">${delay.updatedAt.toLocaleTimeString(getLocale())}</span>
          </div>
        </div>
      </div>
    `;
  }

  private renderAircraftPopup(pos: PositionSample): string {
    const callsign = escapeHtml(pos.callsign || pos.icao24);
    const onGroundBadge = pos.onGround ? 'low' : 'elevated';
    const statusLabel = pos.onGround ? t('popups.aircraft.ground') : t('popups.aircraft.airborne');
    const altDisplay = pos.altitudeFt > 0 ? `FL${Math.round(pos.altitudeFt / 100)} (${pos.altitudeFt.toLocaleString(getLocale())} ft)` : t('popups.aircraft.ground');

    return `
      <div class="popup-header aircraft">
        <span class="popup-icon">&#9992;</span>
        <span class="popup-title">${callsign}</span>
        <span class="popup-badge ${onGroundBadge}">${statusLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">ICAO24: ${escapeHtml(pos.icao24)}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.aircraft.altitude')}</span>
            <span class="stat-value">${altDisplay}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.aircraft.speed')}</span>
            <span class="stat-value">${pos.groundSpeedKts} kts</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.aircraft.heading')}</span>
            <span class="stat-value">${Math.round(pos.trackDeg)}&deg;</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.aircraft.position')}</span>
            <span class="stat-value">${pos.lat.toFixed(4)}&deg;, ${pos.lon.toFixed(4)}&deg;</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.source')}</span>
            <span class="stat-value">${formatPositionSource(pos.source)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.updated')}</span>
            <span class="stat-value">${pos.observedAt.toLocaleTimeString(getLocale())}</span>
          </div>
        </div>
${isFeatureAvailable('wingbitsEnrichment') ? `<div class="wingbits-live-section"><div class="wingbits-live-loading" style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));opacity:0.5;padding:4px 0">${t('popups.mapPopup.flight.loadingWingbits')}</div></div>` : ''}
      </div>
    `;
  }

  private renderAPTPopup(apt: APTGroup): string {
    const tacticsHtml = apt.tactics?.length
      ? `<div class="popup-tags">${apt.tactics.map(tactic => `<span class="popup-tag" data-tactic="${escapeHtml(tactic)}">${escapeHtml(aptTacticLabel(tactic))}</span>`).join('')}</div>`
      : '';
    const sectorsHtml = apt.targetSectors?.length
      ? `<div class="popup-subtitle" style="margin-top:6px">${t('popups.mapPopup.targets')}: ${escapeHtml(apt.targetSectors.map(aptSectorLabel).join(t('popups.mapPopup.listSeparator')))}</div>`
      : '';
    const mitreHtml = apt.mitreId && apt.mitreUrl
      ? `<div class="popup-stat"><span class="stat-label">MITRE</span><span class="stat-value"><a class="popup-link" href="${escapeHtml(apt.mitreUrl)}" target="_blank" rel="noopener">${escapeHtml(apt.mitreId)} ↗</a></span></div>`
      : '';
    const activeBadge = apt.active === false
      ? `<span class="popup-badge low">${escapeHtml(statusLabel('inactive'))}</span>`
      : `<span class="popup-badge high">${t('popups.threat')}</span>`;

    return `
      <div class="popup-header apt">
        <span class="popup-title">${escapeHtml(apt.name)}</span>
        ${activeBadge}
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(apt.aka)}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.sponsor')}</span>
            <span class="stat-value">${escapeHtml(countryLabel(apt.sponsor))}</span>
          </div>
          ${mitreHtml}
        </div>
        ${apt.description ? `<p class="popup-description">${escapeHtml(apt.description)}</p>` : ''}
        ${tacticsHtml}
        ${sectorsHtml}
      </div>
    `;
  }


  private renderCyberThreatPopup(threat: CyberThreat): string {
    const severityClass = escapeHtml(threat.severity);
    const sourceLabels: Record<string, string> = {
      feodo: 'Feodo Tracker',
      urlhaus: 'URLhaus',
      c2intel: 'C2 Intel Feeds',
      otx: 'AlienVault OTX',
      abuseipdb: 'AbuseIPDB',
    };
    const sourceLabel = sourceLabels[threat.source] || threat.source;
    const typeLabel = statusLabel(threat.type.replace(/_/g, ' '));
    const tags = (threat.tags || []).slice(0, 6);

    return `
      <div class="popup-header apt ${severityClass}">
        <span class="popup-title">${t('popups.cyberThreat.title')}</span>
        <span class="popup-badge ${severityClass}">${escapeHtml(severityLabel(threat.severity))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(typeLabel)}</div>
        <p class="popup-description">${escapeHtml(t(`popups.cyberThreat.explanations.${threat.type}`))}</p>
        <p class="section-label">${t('popups.cyberThreat.evidence')}</p>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${escapeHtml(threat.indicatorType.toUpperCase())}</span>
            <span class="stat-value" style="overflow-wrap:anywhere">${escapeHtml(threat.indicator)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.country')}</span>
            <span class="stat-value">${escapeHtml(threat.country ? countryLabel(threat.country) : t('popups.unknown'))}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.source')}</span>
            <span class="stat-value">${escapeHtml(sourceLabel)}</span>
          </div>
          ${threat.malwareFamily ? `<div class="popup-stat">
            <span class="stat-label">${t('popups.malware')}</span>
            <span class="stat-value">${escapeHtml(threat.malwareFamily)}</span>
          </div>` : ''}
          ${threat.firstSeen ? `<div class="popup-stat"><span class="stat-label">${t('popups.cyberThreat.firstSeen')}</span><span class="stat-value">${escapeHtml(new Date(threat.firstSeen).toLocaleString(getLocale()))}</span></div>` : ''}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.lastSeen')}</span>
            <span class="stat-value">${escapeHtml(threat.lastSeen ? new Date(threat.lastSeen).toLocaleString(getLocale()) : t('popups.unknown'))}</span>
          </div>
        </div>
        ${tags.length > 0 ? `
        <div class="popup-tags">
          ${tags.map((tag) => `<span class="popup-tag">${escapeHtml(tag)}</span>`).join('')}
        </div>` : ''}
        ${threat.firstSeen ? `<p class="popup-description">${t('popups.cyberThreat.firstSeenNote')}</p>` : ''}
        ${(threat.tags || []).includes('malware_download') ? `<p class="popup-description">${t('popups.cyberThreat.downloadTag')}</p>` : ''}
        ${threat.malwareFamily ? `<p class="popup-description">${t('popups.cyberThreat.familyNote')}</p>` : ''}
        <p class="popup-description">${t('popups.cyberThreat.approximateLocation')}</p>
        ${threat.indicatorType === 'ip' ? renderCyberNetworkSection() : ''}
      </div>
    `;
  }

  private renderNuclearPopup(facility: NuclearFacility): string {
    const typeLabels: Record<string, string> = {
      'plant': t('popups.nuclear.types.plant'),
      'enrichment': t('popups.nuclear.types.enrichment'),
      'weapons': t('popups.nuclear.types.weapons'),
      'research': t('popups.nuclear.types.research'),
      'reprocessing': t('popups.nuclear.types.reprocessing'),
      'test-site': t('popups.nuclear.types.testSite'),
    };
    const statusColors: Record<string, string> = {
      'active': 'elevated',
      'contested': 'high',
      'decommissioned': 'low',
    };

    return `
      <div class="popup-header nuclear">
        <span class="popup-title">${escapeHtml(facility.name.toUpperCase())}</span>
        <span class="popup-badge ${statusColors[facility.status] || 'low'}">${escapeHtml(statusLabel(facility.status))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${escapeHtml(typeLabels[facility.type] || facility.type.toUpperCase())}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.status')}</span>
            <span class="stat-value" data-status="${escapeHtml(facility.status)}">${escapeHtml(statusLabel(facility.status))}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${facility.lat.toFixed(2)}°, ${facility.lon.toFixed(2)}°</span>
          </div>
        </div>
        <p class="popup-description">${t('popups.nuclear.description')}</p>
        ${(facility.operationalSince || facility.treaties?.length || facility.iaeaStatus || facility.keyEvents?.length) ? `
        <div class="popup-section">
          <details>
            <summary>📜 ${t('popups.mapPopup.historicalProfile')}</summary>
            <div class="popup-section-content">
              ${facility.operationalSince ? `
              <div class="popup-stat">
                <span class="stat-label">${t('popups.mapPopup.history.operationalSince')}</span>
                <span class="stat-value">${escapeHtml(facility.operationalSince)}</span>
              </div>` : ''}
              ${facility.treaties?.length ? `
              <div class="popup-stat">
                <span class="stat-label">${t('popups.mapPopup.history.treaties')}</span>
                <span class="stat-value">${facility.treaties.map(escapeHtml).join(', ')}</span>
              </div>` : ''}
              ${facility.iaeaStatus ? `
              <div class="popup-stat">
                <span class="stat-label">${t('popups.mapPopup.history.iaeaStatus')}</span>
                <span class="stat-value">${escapeHtml(facility.iaeaStatus)}</span>
              </div>` : ''}
              ${facility.keyEvents?.length ? `
              <div class="popup-stat">
                <span class="stat-label">${t('popups.mapPopup.history.keyEvents')}</span>
                <span class="stat-value">${facility.keyEvents.map(escapeHtml).join('<br>')}</span>
              </div>` : ''}
            </div>
          </details>
        </div>` : ''}
      </div>
    `;
  }

  private renderEconomicPopup(center: EconomicCenter): string {
    const typeLabels: Record<string, string> = {
      'exchange': t('popups.economic.types.exchange'),
      'central-bank': t('popups.economic.types.centralBank'),
      'financial-hub': t('popups.economic.types.financialHub'),
    };
    const typeIcons: Record<string, string> = {
      'exchange': '📈',
      'central-bank': '🏛',
      'financial-hub': '💰',
    };

    const marketStatus = center.marketHours ? this.getMarketStatus(center.marketHours) : null;
    const marketStatusLabel = marketStatus
      ? marketStatus === 'open'
        ? t('popups.open')
        : marketStatus === 'closed'
          ? t('popups.economic.closed')
          : t('popups.unknown')
      : '';

    return `
      <div class="popup-header economic ${center.type}">
        <span class="popup-title">${typeIcons[center.type] || ''} ${escapeHtml(center.name.toUpperCase())}</span>
        <span class="popup-badge ${marketStatus === 'open' ? 'elevated' : 'low'}">${escapeHtml(marketStatusLabel || typeLabels[center.type] || '')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        ${center.description ? `<p class="popup-description">${escapeHtml(center.description)}</p>` : ''}
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${escapeHtml(typeLabels[center.type] || center.type.toUpperCase())}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.country')}</span>
            <span class="stat-value">${escapeHtml(countryLabel(center.country))}</span>
          </div>
          ${center.marketHours ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.tradingHours')}</span>
            <span class="stat-value">${escapeHtml(center.marketHours.open)} - ${escapeHtml(center.marketHours.close)}</span>
          </div>
          ` : ''}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${center.lat.toFixed(2)}°, ${center.lon.toFixed(2)}°</span>
          </div>
        </div>
      </div>
    `;
  }


  private renderIrradiatorPopup(irradiator: GammaIrradiator): string {
    return `
      <div class="popup-header irradiator">
        <span class="popup-title">☢ ${escapeHtml(irradiator.city.toUpperCase())}</span>
        <span class="popup-badge elevated">${t('popups.gamma')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${t('popups.irradiator.subtitle')}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.country')}</span>
            <span class="stat-value">${escapeHtml(countryLabel(irradiator.country))}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.city')}</span>
            <span class="stat-value">${escapeHtml(irradiator.city)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${irradiator.lat.toFixed(2)}°, ${irradiator.lon.toFixed(2)}°</span>
          </div>
        </div>
        <p class="popup-description">${t('popups.irradiator.description')}</p>
      </div>
    `;
  }


  private renderReservoirLevelPopup(r: ReservoirLevel): string {
    const locale = getLocale();
    const ctx = { t, locale, nowMs: Date.now() };
    const tone = reservoirChipTone(r.status);
    const signed = (v: number | null) => (v == null ? '\u2014' : escapeHtml(formatSignedMetres(v, locale)));
    const stat = (label: string, value: string, extraClass = '') =>
      `<div class="popup-stat"><span class="stat-label">${escapeHtml(label)}</span><span class="stat-value${extraClass}">${value}</span></div>`;
    const anomalyLabel = r.latest
      ? t('components.reservoirLevels.popup.anomaly', { month: formatMonth(r.latest.observedAt, locale) })
      : t('components.reservoirLevels.popup.anomalyPlain');
    const spark = reservoirSparkline(r, 240, 40);
    return `
      <div class="wl-popup wl-tone-${tone}">
        <div class="popup-header">
          <span class="popup-title wl-popup-title">${escapeHtml(r.name)}<span class="wl-popup-place">${escapeHtml(reservoirPlace(r, locale))}</span></span>
          <span class="wl-chip">${escapeHtml(reservoirStatusLabel(r, t))}</span>
          <button class="popup-close" aria-label="${t('common.close')}">×</button>
        </div>
        <div class="popup-body">
          ${r.why ? `<p class="wl-popup-why">${escapeHtml(r.why)}</p>` : ''}
          <div class="popup-stats">
            ${stat(t('components.reservoirLevels.popup.level'), r.latest
              ? escapeHtml(t('components.reservoirLevels.popup.levelValue', { value: formatMetres(r.latest.levelM, locale) }))
              : '\u2014')}
            ${stat(anomalyLabel, signed(r.seasonalAnomalyM), r.seasonalAnomalyM == null ? '' : ' wl-popup-anomaly')}
            ${stat(t('components.reservoirLevels.popup.changePrev'), signed(r.changePrevM))}
            ${stat(t('components.reservoirLevels.popup.change90'), signed(r.change90dM))}
            ${stat(t('components.reservoirLevels.popup.change365'), signed(r.change365dM))}
            ${stat(t('components.reservoirLevels.popup.measured'), escapeHtml(reservoirMeasured(r, ctx, true)))}
          </div>
          ${this.renderReservoirWaterExtent(r)}
          ${this.renderReservoirNextPass(r)}
          ${spark ? `<div class="wl-popup-spark" role="img" aria-label="${escapeHtml(t('components.reservoirLevels.popup.sparkline'))}">${spark}</div>` : ''}
          <p class="wl-popup-source">${escapeHtml(t('components.reservoirLevels.source'))} <a href="${RESERVOIR_SOURCE_URL}" target="_blank" rel="noopener noreferrer">NASA ICESat-2 ATL13</a> / <a href="${RESERVOIR_ATL06_SOURCE_URL}" target="_blank" rel="noopener noreferrer">ATL06</a> (NSIDC) · ${escapeHtml(t('components.reservoirLevels.processedWith'))} <a href="${RESERVOIR_PROCESSING_URL}" target="_blank" rel="noopener noreferrer">SlideRule Earth</a></p>
        </div>
      </div>
    `;
  }

  // Radar water extent of the lake's core box (#10714), seeded from Sentinel-1.
  private renderReservoirWaterExtent(r: ReservoirLevel): string {
    if (!STRATEGIC_RESERVOIR_SITES.some(site => site.id === r.id)) return '';
    return renderWaterExtentRow(r.id, t);
  }

  // Next ICESat-2 crossing of the lake; filled in by hydrateReservoirSections once the orbital catalog resolves.
  private renderReservoirNextPass(r: ReservoirLevel): string {
    if (!STRATEGIC_RESERVOIR_SITES.some(site => site.id === r.id)) return '';
    return `<div class="wl-next-pass" data-wl-next-pass="${escapeHtml(r.id)}">
      <span class="wl-next-pass-label">${escapeHtml(t('components.reservoirLevels.nextPass.label'))}</span>
      <span class="wl-next-pass-value">${escapeHtml(t('components.reservoirLevels.nextPass.loading'))}</span>
    </div>`;
  }

  // Strategic reservoir level beside a dam-related event at the same site.
  private renderReservoirSiteContext(lat: number, lon: number, text: string): string {
    const site = reservoirAtSite(lat, lon, text);
    if (!site) return '';
    return `<div class="popup-section wl-site-context" data-wl-site-context="${escapeHtml(site.id)}">
      <span class="section-label">${escapeHtml(t('components.reservoirLevels.siteContext.label'))}</span>
      <div class="wl-site-context-name">${escapeHtml(site.name)}</div>
      <div class="wl-site-context-level">${escapeHtml(t('components.reservoirLevels.nextPass.loading'))}</div>
    </div>`;
  }

  private hydrateReservoirSections(popup: HTMLElement): void {
    const nextPass = popup.querySelector<HTMLElement>('[data-wl-next-pass]');
    const waterExtent = popup.querySelector<HTMLElement>('[data-wl-water-extent]');
    const site = popup.querySelector<HTMLElement>('[data-wl-site-context]');
    const locale = getLocale();
    if (nextPass || waterExtent) {
      this.reservoirScan?.abort();
      this.reservoirScan = new AbortController();
    }
    const scan = this.reservoirScan;
    if (waterExtent && scan) {
      void import('@/services/orbital/object-imagery').then(({ loadReservoirWaterExtent }) => loadReservoirWaterExtent(waterExtent.dataset.wlWaterExtent!, scan.signal)).catch(() => WATER_UNAVAILABLE).then((extent) => {
        if (scan.signal.aborted || !waterExtent.isConnected) return;
        fillWaterExtentRow(waterExtent, extent, { t, locale, nowMs: Date.now() });
        this.clampPopupToViewport();
      });
    }
    if (nextPass && scan) {
      const id = nextPass.dataset.wlNextPass!;
      void loadReservoirNextPasses(STRATEGIC_RESERVOIR_SITES, { signal: scan.signal }).then((passes) => {
        const value = nextPass.querySelector('.wl-next-pass-value');
        if (!value || !nextPass.isConnected) return;
        const pass = passes?.get(id);
        value.textContent = pass ? reservoirNextPassText(pass, t, locale) : t('components.reservoirLevels.nextPass.unavailable');
        this.clampPopupToViewport();
      });
    }
    if (site) {
      const id = site.dataset.wlSiteContext!;
      void loadReservoirLevelsById().catch(() => new Map<string, ReservoirLevel>()).then((levels) => {
        const line = site.querySelector('.wl-site-context-level');
        if (!line || !site.isConnected) return;
        const level = levels.get(id);
        if (!level) { line.textContent = t('components.reservoirLevels.unavailable'); return; }
        site.querySelector('.wl-site-context-name')?.remove();
        line.replaceWith(reservoirCard(level, { t, locale, nowMs: Date.now() }, { compact: true }));
        this.clampPopupToViewport();
      });
    }
  }

  private renderStorageFacilityPopup(facility: StorageFacilityPopupData): string {
    const typeLabel = escapeHtml(storageFacilityTypeLabel(facility.facilityType));
    const operator = facility.operator
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.operator')}</span><span class="stat-value">${escapeHtml(facility.operator)}</span></div>`
      : '';
    return `
      <div class="popup-header">
        <span class="popup-title">${escapeHtml(facility.name)}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${typeLabel} · ${escapeHtml(countryLabel(facility.country))} · ${escapeHtml(facility.capacityDisplay || '—')}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.status')}</span>
            <span class="stat-value">${escapeHtml(statusLabel(facility.badge))}</span>
          </div>
          ${operator}
        </div>
        <button type="button" class="popup-link" data-open-storage-atlas="${escapeHtml(facility.id)}">${t('popups.storageFacility.openInAtlas')}</button>
      </div>
    `;
  }

  private renderPipelinePopup(pipeline: Pipeline): string {
    const typeLabels: Record<string, string> = {
      'oil': t('popups.pipeline.types.oil'),
      'gas': t('popups.pipeline.types.gas'),
      'products': t('popups.pipeline.types.products'),
    };
    const typeColors: Record<string, string> = {
      'oil': 'high',
      'gas': 'elevated',
      'products': 'low',
    };
    const statusLabels: Record<string, string> = {
      'operating': t('popups.pipeline.status.operating'),
      'construction': t('popups.pipeline.status.construction'),
    };
    const typeIcon = pipeline.type === 'oil' ? '🛢' : pipeline.type === 'gas' ? '🔥' : '⛽';

    return `
      <div class="popup-header pipeline ${pipeline.type}">
        <span class="popup-title">${typeIcon} ${escapeHtml(pipeline.name.toUpperCase())}</span>
        <span class="popup-badge ${typeColors[pipeline.type] || 'low'}">${escapeHtml(statusLabel(pipeline.type))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${typeLabels[pipeline.type] || t('popups.pipeline.title')}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.status')}</span>
            <span class="stat-value">${escapeHtml(statusLabels[pipeline.status] || statusLabel(pipeline.status))}</span>
          </div>
          ${pipeline.capacity ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.capacity')}</span>
            <span class="stat-value">${escapeHtml(pipeline.capacity)}</span>
          </div>
          ` : ''}
          ${pipeline.length ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.length')}</span>
            <span class="stat-value">${escapeHtml(pipeline.length)}</span>
          </div>
          ` : ''}
          ${pipeline.operator ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.operator')}</span>
            <span class="stat-value">${escapeHtml(pipeline.operator)}</span>
          </div>
          ` : ''}
        </div>
        ${pipeline.countries && pipeline.countries.length > 0 ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.countries')}</span>
            <div class="popup-tags">
              ${pipeline.countries.map(c => `<span class="popup-tag">${escapeHtml(c)}</span>`).join('')}
            </div>
          </div>
        ` : ''}
        <p class="popup-description">${t('popups.pipeline.description', { type: pipeline.type, status: pipeline.status === 'operating' ? t('popups.pipelineStatusDesc.operating') : t('popups.pipelineStatusDesc.construction') })}</p>
      </div>
    `;
  }


  private cableExpiryTimers: number[] = [];

  private async loadCableEvidence(popup: HTMLElement, cable: UnderseaCable): Promise<void> {
    const section = popup.querySelector<HTMLElement>('.cable-evidence');
    if (!section) return;
    const last = getLastCableIncident(cable.id);
    const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const add = (item: Omit<CableObservation, 'source'> & { source: string }) => {
      if (this.popup !== popup) return;
      const { source, summary, observedAt, expiresAt, historyUntil, url } = item;
      const row = document.createElement('div');
      const heading = document.createElement('span');
      heading.className = 'section-label';
      const provider = document.createElement(url ? 'a' : 'strong');
      if (provider instanceof HTMLAnchorElement && url) {
        provider.href = url;
        provider.target = '_blank';
        provider.rel = 'noopener noreferrer';
      }
      provider.textContent = source;
      const text = document.createElement('p');
      text.className = 'popup-description';
      text.append(provider, ' · ', summary);
      const dates = document.createElement('small');
      const refresh = () => {
        const now = Date.now();
        const expired = now >= expiresAt;
        const deadline = expired ? historyUntil : expiresAt;
        if (!deadline || now >= deadline) {
          row.remove();
          section.hidden = !section.childElementCount;
          return;
        }
        heading.textContent = source === 'NGA' ? t('popups.cable.history')
          : source !== 'AARNet' ? t('popups.cable.countryContext')
          : expired ? t('popups.cable.routeHistory') : t('popups.cable.routeNotice');
        dates.textContent = utc(observedAt) + ' · ' + t(expired ? 'popups.expired' : 'popups.expires') + ' ' + utc(expiresAt);
        // A 90-day history window exceeds the browser's signed 32-bit timer limit.
        this.cableExpiryTimers.push(window.setTimeout(refresh, Math.min(deadline - now, 2_147_483_647)));
      };
      row.append(heading, text, dates);
      section.hidden = false;
      if (source === 'AARNet') section.prepend(row);
      else section.append(row);
      refresh();
      if (!this.isMobileSheet && popup.isConnected) this.clampPopupToViewport();
    };
    if (last) add({ ...last, observedAt: Date.parse(last.ts) });
    try {
      const { fetchCableEvidence } = await import('@/services/cable-evidence');
      if (this.popup === popup) await fetchCableEvidence(cable, add);
    } catch {
      // Independent sources cannot change the cable status.
    }
  }

  private renderCablePopup(cable: UnderseaCable): string {
    const advisory = this.getLatestCableAdvisory(cable.id);
    const repairShip = this.getPriorityRepairShip(cable.id);
    const healthRecord = getCableHealthRecord(cable.id);

    // Health data takes priority over advisory for status display
    let statusLabel: string;
    let statusBadge: string;
    if (healthRecord?.status === 'fault') {
      statusLabel = t('popups.cable.fault');
      statusBadge = 'high';
    } else if (healthRecord?.status === 'degraded') {
      statusLabel = t('popups.cable.degraded');
      statusBadge = 'elevated';
    } else if (advisory) {
      statusLabel = advisory.severity === 'fault' ? t('popups.cable.fault') : t('popups.cable.degraded');
      statusBadge = advisory.severity === 'fault' ? 'high' : 'elevated';
    } else if (healthRecord?.status === 'ok') {
      statusLabel = t('popups.cable.active');
      statusBadge = 'low';
    } else {
      statusLabel = t('popups.unknown');
      statusBadge = 'info';
    }
    const repairEta = repairShip?.eta || advisory?.repairEta;
    const cableName = escapeHtml(cable.name.toUpperCase());
    const safeStatusLabel = escapeHtml(statusLabel);
    const safeRepairEta = repairEta ? escapeHtml(repairEta) : '';
    const advisoryTitle = advisory ? escapeHtml(advisory.title) : '';
    const advisoryImpact = advisory ? escapeHtml(advisory.impact) : '';
    const advisoryDescription = advisory ? escapeHtml(advisory.description) : '';
    const repairShipName = repairShip ? escapeHtml(repairShip.name) : '';
    const repairShipNote = repairShip ? escapeHtml(repairShip.note || t('popups.repairShip.note')) : '';

    return `
      <div class="popup-header cable">
        <span class="popup-title">🌐 ${cableName}</span>
        <span class="popup-badge ${statusBadge}">${cable.major ? t('popups.cable.major') : t('popups.cable.cable')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${t('popups.cable.subtitle')}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${t('popups.cable.type')}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.waypoints')}</span>
            <span class="stat-value">${getCableSegments(cable).reduce((sum, seg) => sum + seg.length, 0)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.status')}</span>
            <span class="stat-value">${safeStatusLabel}</span>
          </div>
          ${repairEta ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.repairEta')}</span>
            <span class="stat-value">${safeRepairEta}</span>
          </div>
          ` : ''}
        </div>
        ${advisory ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.cable.advisory')}</span>
            <div class="popup-tags">
              <span class="popup-tag">${advisoryTitle}</span>
              <span class="popup-tag">${advisoryImpact}</span>
            </div>
            <p class="popup-description">${advisoryDescription}</p>
          </div>
        ` : ''}
        ${repairShip ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.cable.repairDeployment')}</span>
            <div class="popup-tags">
              <span class="popup-tag">${repairShipName}</span>
              <span class="popup-tag">${repairShip.status === 'on-station' ? t('popups.cable.repairStatus.onStation') : t('popups.cable.repairStatus.enRoute')}</span>
            </div>
            <p class="popup-description">${repairShipNote}</p>
          </div>
        ` : ''}
        ${healthRecord?.evidence?.length ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.cable.health.evidence')}</span>
            <ul class="evidence-list">
              ${healthRecord.evidence.map((e) => `<li class="evidence-item"><strong>${escapeHtml(e.source)}</strong>: ${escapeHtml(e.summary)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}
        <div class="popup-section cable-evidence" hidden></div>
        <p class="popup-description">${t('popups.cable.description')}</p>
      </div>
    `;
  }

  private renderCableAdvisoryPopup(advisory: CableAdvisory): string {
    const cable = UNDERSEA_CABLES.find((item) => item.id === advisory.cableId);
    const timeAgo = this.getTimeAgo(advisory.reported);
    const statusLabel = advisory.severity === 'fault' ? t('popups.cable.fault') : t('popups.cable.degraded');
    const cableName = escapeHtml(cable?.name.toUpperCase() || advisory.cableId.toUpperCase());
    const advisoryTitle = escapeHtml(advisory.title);
    const advisoryImpact = escapeHtml(advisory.impact);
    const advisoryEta = advisory.repairEta ? escapeHtml(advisory.repairEta) : '';
    const advisoryDescription = escapeHtml(advisory.description);

    return `
      <div class="popup-header cable">
        <span class="popup-title">🚨 ${cableName}</span>
        <span class="popup-badge ${advisory.severity === 'fault' ? 'high' : 'elevated'}">${statusLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${advisoryTitle}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.cableAdvisory.reported')}</span>
            <span class="stat-value">${timeAgo}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.cableAdvisory.impact')}</span>
            <span class="stat-value">${advisoryImpact}</span>
          </div>
          ${advisory.repairEta ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.cableAdvisory.eta')}</span>
            <span class="stat-value">${advisoryEta}</span>
          </div>
          ` : ''}
        </div>
        <p class="popup-description">${advisoryDescription}</p>
      </div>
    `;
  }

  private renderRepairShipPopup(ship: RepairShip): string {
    const cable = UNDERSEA_CABLES.find((item) => item.id === ship.cableId);
    const shipName = escapeHtml(ship.name.toUpperCase());
    const cableLabel = escapeHtml(cable?.name || ship.cableId);
    const shipEta = escapeHtml(ship.eta);
    const shipOperator = ship.operator ? escapeHtml(ship.operator) : '';
    const shipNote = escapeHtml(ship.note || t('popups.repairShip.description'));

    return `
      <div class="popup-header cable">
        <span class="popup-title">🚢 ${shipName}</span>
        <span class="popup-badge elevated">${t('popups.repairShip.badge')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${cableLabel}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.status')}</span>
            <span class="stat-value">${ship.status === 'on-station' ? t('popups.repairShip.status.onStation') : t('popups.repairShip.status.enRoute')}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.cableAdvisory.eta')}</span>
            <span class="stat-value">${shipEta}</span>
          </div>
          ${ship.operator ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.operator')}</span>
            <span class="stat-value">${shipOperator}</span>
          </div>
          ` : ''}
        </div>
        <p class="popup-description">${shipNote}</p>
      </div>
    `;
  }

  private getLatestCableAdvisory(cableId: string): CableAdvisory | undefined {
    const advisories = this.cableAdvisories.filter((item) => item.cableId === cableId);
    return advisories.reduce<CableAdvisory | undefined>((latest, advisory) => {
      if (!latest) return advisory;
      return advisory.reported.getTime() > latest.reported.getTime() ? advisory : latest;
    }, undefined);
  }

  private getPriorityRepairShip(cableId: string): RepairShip | undefined {
    const ships = this.repairShips.filter((item) => item.cableId === cableId);
    if (ships.length === 0) return undefined;
    const onStation = ships.find((ship) => ship.status === 'on-station');
    return onStation || ships[0];
  }

  private renderOutagePopup(outage: InternetOutage): string {
    const severityColors: Record<string, string> = {
      'total': 'high',
      'major': 'elevated',
      'partial': 'low',
    };
    const severityLabels: Record<string, string> = {
      'total': t('popups.outage.levels.total'),
      'major': t('popups.outage.levels.major'),
      'partial': t('popups.outage.levels.partial'),
    };
    const timeAgo = this.getTimeAgo(outage.pubDate);
    const severityClass = escapeHtml(outage.severity);

    return `
      <div class="popup-header outage ${severityClass}">
        <span class="popup-title">📡 ${escapeHtml(countryLabel(outage.country).toLocaleUpperCase(getCurrentLanguageTag()))}</span>
        <span class="popup-badge ${severityColors[outage.severity] || 'low'}">${severityLabels[outage.severity] || t('popups.outage.levels.disruption')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(outage.title)}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.severity')}</span>
            <span class="stat-value">${escapeHtml(severityLabels[outage.severity] || severityLabel(outage.severity))}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.outage.reported')}</span>
            <span class="stat-value">${timeAgo}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${outage.lat.toFixed(2)}°, ${outage.lon.toFixed(2)}°</span>
          </div>
        </div>
        ${outage.categories && outage.categories.length > 0 ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.outage.categories')}</span>
            <div class="popup-tags">
              ${outage.categories.slice(0, 5).map(c => `<span class="popup-tag">${escapeHtml(c)}</span>`).join('')}
            </div>
          </div>
        ` : ''}
        ${outage.description ? `<p class="popup-description">${escapeHtml(outage.description.slice(0, 250))}${outage.description.length > 250 ? '...' : ''}</p>` : ''}
        <a href="${sanitizeUrl(outage.link)}" target="_blank" rel="noopener noreferrer" class="popup-link">${t('popups.outage.readReport')} →</a>
      </div>
    `;
  }

  private renderDatacenterPopup(dc: AIDataCenter): string {
    const statusColors: Record<string, string> = {
      'existing': 'normal',
      'planned': 'elevated',
      'decommissioned': 'low',
    };
    const statusLabels: Record<string, string> = {
      'existing': t('popups.datacenter.status.existing'),
      'planned': t('popups.datacenter.status.planned'),
      'decommissioned': t('popups.datacenter.status.decommissioned'),
    };


    return `
      <div class="popup-header datacenter ${dc.status}">
        <span class="popup-title">🖥️ ${escapeHtml(dc.name)}</span>
        <span class="popup-badge ${statusColors[dc.status] || 'normal'}">${statusLabels[dc.status] || t('popups.datacenter.status.unknown')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(dc.owner)} • ${escapeHtml(countryLabel(dc.country))}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.datacenter.gpuChipCount')}</span>
            <span class="stat-value">${dc.chipCount != null ? formatCompactChips(dc.chipCount, chipCountPrefix(dc)) : t('popups.unknown')}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.datacenter.chipType')}</span>
            <span class="stat-value">${escapeHtml(dc.chipType || t('popups.unknown'))}</span>
          </div>
          ${dc.chipCount == null && dc.h100Equivalent != null ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.datacenter.h100Equivalent')}</span>
            <span class="stat-value">${formatCompactChips(dc.h100Equivalent, '~')}</span>
          </div>
          ` : ''}
          ${dc.powerMW != null ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.datacenter.power')}</span>
            <span class="stat-value">${formatDatacenterPower(dc.powerMW)}</span>
          </div>
          ` : ''}
          ${dc.sector ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.datacenter.sector')}</span>
            <span class="stat-value">${escapeHtml(datacenterSectorLabel(dc.sector))}</span>
          </div>
          ` : ''}
        </div>
        ${dc.note ? `<p class="popup-description">${escapeHtml(dc.note)}</p>` : ''}
        ${this.renderDatacenterDetails(dc)}
        <div class="popup-attribution">${t(datacenterAttributionKey(dc))}</div>
      </div>
    `;
  }

  private renderDatacenterDetails(dc: AIDataCenter): string {
    const label = (key: string) => t(`popups.datacenter.details.${key}`);
    const unknown = label('notAvailable');
    const number = (value: number) => value.toLocaleString(getCurrentLanguageTag(), { maximumFractionDigits: 20 });
    const row = (name: string, value: string) => `<div><dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd></div>`;
    const sourceUrl = dc.sourceUrl ? sanitizeUrl(dc.sourceUrl) : '';
    return `
      <details class="datacenter-details">
        <summary>${label('more')}</summary>
        <h3>${escapeHtml(dc.name)}</h3>
        ${dc.description ? `<p>${escapeHtml(dc.description)}</p>` : ''}
        <dl>
          ${row(label('owner'), dc.owner)}
          ${row(t('popups.datacenter.gpuChipCount'), dc.chipCount != null ? `${chipCountPrefix(dc)}${number(dc.chipCount)}` : unknown)}
          ${dc.h100Equivalent != null ? row(t('popups.datacenter.h100Equivalent'), `~${number(dc.h100Equivalent)}`) : ''}
          ${row(t('popups.datacenter.chipType'), dc.chipType || unknown)}
          ${row(label('power'), dc.powerMW != null ? formatDatacenterPower(dc.powerMW, { precise: true }) : unknown)}
          ${row(label('powerBasis'), dc.powerBasis ? label(dc.powerBasis) : unknown)}
          ${row(label('location'), dc.locationPrecision ? label(dc.locationPrecision) : label('locationUnknown'))}
          ${row(label('firstOperationalDate'), dc.firstOperationalDate || unknown)}
          ${row(label('sourceDate'), dc.sourceDate || unknown)}
          ${row(label('metadataReviewedAt'), dc.metadataReviewedAt || unknown)}
          ${dc.leadSponsor ? row(label('leadSponsor'), dc.leadSponsor) : ''}
          ${dc.budgetUsd != null ? row(label('budget'), formatUsdAmount(dc.budgetUsd)) : ''}
        </dl>
        <p>${label('powerCaveat')}</p>
        <p>${label('freshness')}</p>
        ${isEpochDatacenter(dc) ? `<a href="${EPOCH_GPU_CLUSTERS_URL}" target="_blank" rel="noopener noreferrer">${label('dataset')} ↗</a>` : ''}
        ${isEpochFrontierDatacenter(dc) ? `<a href="${EPOCH_FRONTIER_DATA_CENTERS_URL}" target="_blank" rel="noopener noreferrer">${label('datasetFrontier')} ↗</a>` : ''}
        ${dc.sovereignAiIndex ? `<a href="${SOVEREIGN_AI_INDEX_URL}" target="_blank" rel="noopener noreferrer">${label('sovereignIndex')} ↗</a>` : ''}
        ${sourceUrl ? `<a href="${sourceUrl}" target="_blank" rel="noopener noreferrer">${label('evidence')} ↗</a>` : ''}
      </details>
    `;
  }

  private renderStartupHubPopup(hub: StartupHub): string {
    const tierLabels: Record<string, string> = {
      'mega': t('popups.startupHub.tiers.mega'),
      'major': t('popups.startupHub.tiers.major'),
      'emerging': t('popups.startupHub.tiers.emerging'),
    };
    const tierIcons: Record<string, string> = { 'mega': '🦄', 'major': '🚀', 'emerging': '💡' };
    return `
      <div class="popup-header startup-hub ${hub.tier}">
        <span class="popup-title">${tierIcons[hub.tier] || '🚀'} ${escapeHtml(hub.name)}</span>
        <span class="popup-badge ${hub.tier}">${tierLabels[hub.tier] || t('popups.startupHub.tiers.hub')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(hub.city)}, ${escapeHtml(countryLabel(hub.country))}</div>
        ${hub.unicorns ? `
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.startupHub.unicorns')}</span>
            <span class="stat-value">${hub.unicorns}+</span>
          </div>
        </div>
        ` : ''}
        ${hub.description ? `<p class="popup-description">${escapeHtml(hub.description)}</p>` : ''}
      </div>
    `;
  }

  private renderCloudRegionPopup(region: CloudRegion): string {
    const providerNames: Record<string, string> = { 'aws': 'Amazon Web Services', 'gcp': 'Google Cloud Platform', 'azure': 'Microsoft Azure', 'cloudflare': 'Cloudflare' };
    const providerIcons: Record<string, string> = { 'aws': '🟠', 'gcp': '🔵', 'azure': '🟣', 'cloudflare': '🟡' };
    return `
      <div class="popup-header cloud-region ${region.provider}">
        <span class="popup-title">${providerIcons[region.provider] || '☁️'} ${escapeHtml(region.name)}</span>
        <span class="popup-badge ${region.provider}">${escapeHtml(region.provider.toUpperCase())}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(region.city)}, ${escapeHtml(countryLabel(region.country))}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.cloudRegion.provider')}</span>
            <span class="stat-value">${escapeHtml(providerNames[region.provider] || region.provider)}</span>
          </div>
          ${region.zones ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.cloudRegion.availabilityZones')}</span>
            <span class="stat-value">${region.zones}</span>
          </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  private renderTechHQPopup(hq: TechHQ): string {
    const typeLabels: Record<string, string> = {
      'faang': t('popups.techHQ.types.faang'),
      'unicorn': t('popups.techHQ.types.unicorn'),
      'public': t('popups.techHQ.types.public'),
    };
    const typeIcons: Record<string, string> = { 'faang': '🏛️', 'unicorn': '🦄', 'public': '🏢' };
    return `
      <div class="popup-header tech-hq ${hq.type}">
        <span class="popup-title">${typeIcons[hq.type] || '🏢'} ${escapeHtml(hq.company)}</span>
        <span class="popup-badge ${hq.type}">${typeLabels[hq.type] || t('popups.techHQ.types.tech')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(hq.city)}, ${escapeHtml(countryLabel(hq.country))}</div>
        <div class="popup-stats">
          ${hq.marketCap ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.techHQ.marketCap')}</span>
            <span class="stat-value">${escapeHtml(hq.marketCap)}</span>
          </div>
          ` : ''}
          ${hq.employees ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.techHQ.employees')}</span>
            <span class="stat-value">${hq.employees.toLocaleString(getLocale())}</span>
          </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  private renderAcceleratorPopup(acc: Accelerator): string {
    const typeLabels: Record<string, string> = {
      'accelerator': t('popups.accelerator.types.accelerator'),
      'incubator': t('popups.accelerator.types.incubator'),
      'studio': t('popups.accelerator.types.studio'),
    };
    const typeIcons: Record<string, string> = { 'accelerator': '🎯', 'incubator': '🔬', 'studio': '🎨' };
    return `
      <div class="popup-header accelerator ${acc.type}">
        <span class="popup-title">${typeIcons[acc.type] || '🎯'} ${escapeHtml(acc.name)}</span>
        <span class="popup-badge ${acc.type}">${typeLabels[acc.type] || t('popups.accelerator.types.accelerator')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(acc.city)}, ${escapeHtml(countryLabel(acc.country))}</div>
        <div class="popup-stats">
          ${acc.founded ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.accelerator.founded')}</span>
            <span class="stat-value">${acc.founded}</span>
          </div>
          ` : ''}
        </div>
        ${acc.notable && acc.notable.length > 0 ? `
        <div class="popup-notable">
          <span class="notable-label">${t('popups.accelerator.notableAlumni')}</span>
          <span class="notable-list">${acc.notable.map(n => escapeHtml(n)).join(', ')}</span>
        </div>
        ` : ''}
      </div>
    `;
  }

  private renderAILabSitePopup(site: AIResearchLabSite): string {
    const place = [site.city, countryLabel(site.country)].filter(Boolean).map(v => escapeHtml(String(v))).join(', ');
    const close = `<button class="popup-close" aria-label="${t('common.close')}">×</button>`;
    const [only] = site.labs;
    if (site.labs.length === 1 && only) {
      return `
      <div class="popup-header ai-lab">
        <span class="popup-title">🤖 ${escapeHtml(only.name)}</span>
        <span class="popup-badge">${this.aiLabTypeLabel(only)}</span>
        ${close}
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${place}</div>
        ${this.renderAILabDetails(only)}
      </div>
    `;
    }
    const entries = site.labs.map(lab => `
        <div class="ai-lab-site-entry">
          <div class="ai-lab-site-name"><strong>${escapeHtml(lab.name)}</strong> · ${this.aiLabTypeLabel(lab)}</div>
          ${this.renderAILabDetails(lab)}
        </div>
      `).join('');
    return `
      <div class="popup-header ai-lab cluster">
        <span class="popup-title">🤖 ${escapeHtml(site.city ?? countryLabel(site.country))}</span>
        <span class="popup-badge">${escapeHtml(t('popups.aiLab.labsCount', { count: String(site.labs.length) }))}</span>
        ${close}
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${place}</div>
        ${entries}
      </div>
    `;
  }

  private aiLabTypeLabel(lab: AIResearchLab): string {
    const typeKey = lab.type === 'research institute' ? 'researchInstitute' : lab.type;
    return escapeHtml(t(`popups.aiLab.types.${typeKey}`));
  }

  private renderAILabDetails(lab: AIResearchLab): string {
    return `
        <div class="popup-stats">
          ${lab.parent ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.aiLab.parent')}</span>
            <span class="stat-value">${escapeHtml(lab.parent)}</span>
          </div>
          ` : ''}
          ${lab.foundedYear ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.aiLab.founded')}</span>
            <span class="stat-value">${lab.foundedYear}</span>
          </div>
          ` : ''}
        </div>
        ${lab.focusAreas && lab.focusAreas.length > 0 ? `
        <div class="popup-notable">
          <span class="notable-label">${t('popups.aiLab.focusAreas')}</span>
          <span class="notable-list">${lab.focusAreas.map(f => escapeHtml(f)).join(', ')}</span>
        </div>
        ` : ''}
        ${lab.description ? `<p class="popup-description">${escapeHtml(lab.description)}</p>` : ''}
    `;
  }

  private renderTechEventPopup(event: TechEventPopupData): string {
    const startDate = parseLocalDate(event.startDate);
    const endDate = parseLocalDate(event.endDate || event.startDate);
    const dateStr = startDate.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric', year: 'numeric' });
    const endDateStr = endDate > startDate && endDate.toDateString() !== startDate.toDateString()
      ? ` - ${endDate.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' })}`
      : '';

    const urgencyClass = event.daysUntil <= 7 ? 'urgent' : event.daysUntil <= 30 ? 'soon' : '';
    const daysLabel = event.daysUntil === 0
      ? t('popups.techEvent.days.today')
      : event.daysUntil === 1
        ? t('popups.techEvent.days.tomorrow')
        : t('popups.techEvent.days.inDays', { count: String(event.daysUntil) });

    return `
      <div class="popup-header tech-event ${urgencyClass}">
        <span class="popup-title">📅 ${escapeHtml(event.title)}</span>
        <span class="popup-badge ${urgencyClass}">${daysLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">📍 ${escapeHtml(event.location)}, ${escapeHtml(countryLabel(event.country))}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.techEvent.date')}</span>
            <span class="stat-value">${dateStr}${endDateStr}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(event.location)}</span>
          </div>
        </div>
        ${event.url ? `
        <a href="${sanitizeUrl(event.url)}" target="_blank" rel="noopener noreferrer" class="popup-link">
          ${t('popups.techEvent.moreInformation')} →
        </a>
        ` : ''}
      </div>
    `;
  }

  private renderTechHQClusterPopup(data: TechHQClusterData): string {
    const totalCount = data.count ?? data.items.length;
    const unicornCount = data.unicornCount ?? data.items.filter(h => h.type === 'unicorn').length;
    const faangCount = data.faangCount ?? data.items.filter(h => h.type === 'faang').length;
    const publicCount = data.publicCount ?? data.items.filter(h => h.type === 'public').length;

    const sortedItems = [...data.items].sort((a, b) => {
      const typeOrder = { faang: 0, unicorn: 1, public: 2 };
      return (typeOrder[a.type] ?? 3) - (typeOrder[b.type] ?? 3);
    });

    const listItems = sortedItems.map(hq => {
      const icon = hq.type === 'faang' ? '🏛️' : hq.type === 'unicorn' ? '🦄' : '🏢';
      const marketCap = hq.marketCap ? ` (${escapeHtml(hq.marketCap)})` : '';
      return `<li class="cluster-item ${hq.type}">${icon} ${escapeHtml(hq.company)}${marketCap}</li>`;
    }).join('');

    return `
      <div class="popup-header tech-hq cluster">
        <span class="popup-title">🏙️ ${escapeHtml(data.city)}</span>
        <span class="popup-badge">${t('popups.techHQCluster.companiesCount', { count: String(totalCount) })}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body cluster-popup">
        <div class="popup-subtitle">📍 ${escapeHtml(data.city)}, ${escapeHtml(countryLabel(data.country))}</div>
        <div class="cluster-summary">
          ${faangCount ? `<span class="summary-item faang">🏛️ ${t('popups.techHQCluster.bigTechCount', { count: String(faangCount) })}</span>` : ''}
          ${unicornCount ? `<span class="summary-item unicorn">🦄 ${t('popups.techHQCluster.unicornsCount', { count: String(unicornCount) })}</span>` : ''}
          ${publicCount ? `<span class="summary-item public">🏢 ${t('popups.techHQCluster.publicCount', { count: String(publicCount) })}</span>` : ''}
        </div>
        <ul class="cluster-list">${listItems}</ul>
        ${data.sampled ? `<p class="popup-more">${t('popups.techHQCluster.sampled', { count: String(data.items.length) })}</p>` : ''}
      </div>
    `;
  }

  private renderTechEventClusterPopup(data: TechEventClusterData): string {
    const totalCount = data.count ?? data.items.length;
    const upcomingSoon = data.soonCount ?? data.items.filter(e => e.daysUntil <= 14).length;
    const sortedItems = [...data.items].sort((a, b) => a.daysUntil - b.daysUntil);

    const listItems = sortedItems.map(event => {
      const startDate = parseLocalDate(event.startDate);
      const dateStr = startDate.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
      const urgencyClass = event.daysUntil <= 7 ? 'urgent' : event.daysUntil <= 30 ? 'soon' : '';
      return `<li class="cluster-item ${urgencyClass}">📅 ${dateStr}: ${escapeHtml(event.title)}</li>`;
    }).join('');

    return `
      <div class="popup-header tech-event cluster">
        <span class="popup-title">📅 ${escapeHtml(data.location)}</span>
        <span class="popup-badge">${t('popups.techEventCluster.eventsCount', { count: String(totalCount) })}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body cluster-popup">
        <div class="popup-subtitle">📍 ${escapeHtml(data.location)}, ${escapeHtml(countryLabel(data.country))}</div>
        ${upcomingSoon ? `<div class="cluster-summary"><span class="summary-item soon">⚡ ${t('popups.techEventCluster.upcomingWithin2Weeks', { count: String(upcomingSoon) })}</span></div>` : ''}
        <ul class="cluster-list">${listItems}</ul>
        ${data.sampled ? `<p class="popup-more">${t('popups.techEventCluster.sampled', { count: String(data.items.length) })}</p>` : ''}
      </div>
    `;
  }

  private getMarketStatus(hours: { open: string; close: string; timezone: string }): 'open' | 'closed' | 'unknown' {
    try {
      const now = new Date();
      // Parsed below, so the digits must be Latin whatever the dashboard language is.
      const formatter = new Intl.DateTimeFormat('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: hours.timezone,
      });
      const currentTime = formatter.format(now);
      const [openH = 0, openM = 0] = hours.open.split(':').map(Number);
      const [closeH = 0, closeM = 0] = hours.close.split(':').map(Number);
      const [currH = 0, currM = 0] = currentTime.split(':').map(Number);

      const openMins = openH * 60 + openM;
      const closeMins = closeH * 60 + closeM;
      const currMins = currH * 60 + currM;

      if (currMins >= openMins && currMins < closeMins) {
        return 'open';
      }
      return 'closed';
    } catch {
      return 'unknown';
    }
  }

  private renderMilitaryFlightPopup(flight: MilitaryFlight): string {
    const operatorLabels: Record<string, string> = {
      usaf: 'US Air Force',
      usn: 'US Navy',
      usmc: 'US Marines',
      usa: 'US Army',
      raf: 'Royal Air Force',
      rn: 'Royal Navy',
      faf: 'French Air Force',
      gaf: 'German Air Force',
      plaaf: 'Chinese air force',
      plan: 'Chinese navy',
      vks: 'Russian Aerospace',
      iaf: 'Israeli Air Force',
      nato: 'NATO',
      other: t('popups.unknown'),
    };
    const typeLabels: Record<string, string> = {
      fighter: t('popups.militaryFlight.types.fighter'),
      bomber: t('popups.militaryFlight.types.bomber'),
      transport: t('popups.militaryFlight.types.transport'),
      tanker: t('popups.militaryFlight.types.tanker'),
      awacs: t('popups.militaryFlight.types.awacs'),
      reconnaissance: t('popups.militaryFlight.types.reconnaissance'),
      helicopter: t('popups.militaryFlight.types.helicopter'),
      drone: t('popups.militaryFlight.types.drone'),
      patrol: t('popups.militaryFlight.types.patrol'),
      special_ops: t('popups.militaryFlight.types.specialOps'),
      vip: t('popups.militaryFlight.types.vip'),
      unknown: t('popups.unknown'),
    };
    const confidenceColors: Record<string, string> = {
      high: 'elevated',
      medium: 'low',
      low: 'low',
    };
    const callsign = escapeHtml(flight.callsign || t('popups.unknown'));
    const aircraftTypeBadge = escapeHtml(flight.aircraftType.toUpperCase());
    const operatorLabel = escapeHtml(operatorLabels[flight.operator] || countryLabel(flight.operatorCountry) || t('popups.unknown'));
    const hexCode = escapeHtml(flight.hexCode || '');
    const aircraftType = escapeHtml(typeLabels[flight.aircraftType] || flight.aircraftType);
    const squawk = flight.squawk ? escapeHtml(flight.squawk) : '';
    const note = flight.note ? escapeHtml(flight.note) : '';
    const registration = flight.registration ? escapeHtml(flight.registration) : '';
    const aircraftModel = flight.aircraftModel ? escapeHtml(flight.aircraftModel) : '';

    const climbRateStat = flight.verticalRate !== undefined && flight.verticalRate !== 0 ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryFlight.climbRate')}</span>
            <span class="stat-value">${flight.verticalRate > 0 ? '+' : ''}${Math.round(flight.verticalRate)} fpm</span>
          </div>` : '';

    const enrichedStats = flight.enriched ? [
      flight.enriched.manufacturer ? `<div class="popup-stat"><span class="stat-label">${t('popups.militaryFlight.manufacturer')}</span><span class="stat-value">${escapeHtml(flight.enriched.manufacturer)}</span></div>` : '',
      flight.enriched.owner ? `<div class="popup-stat"><span class="stat-label">${t('popups.militaryFlight.owner')}</span><span class="stat-value">${escapeHtml(flight.enriched.owner)}</span></div>` : '',
      flight.enriched.builtYear ? `<div class="popup-stat"><span class="stat-label">${t('popups.militaryFlight.builtYear')}</span><span class="stat-value">${escapeHtml(flight.enriched.builtYear)}</span></div>` : '',
    ].join('') : '';

    return `
      <div class="popup-header military-flight ${flight.operator}">
        <span class="popup-title">${callsign}</span>
        <span class="popup-badge ${confidenceColors[flight.confidence] || 'low'}">${aircraftTypeBadge}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${operatorLabel}</div>
        ${registration || aircraftModel ? `<div class="popup-subtitle" style="opacity:0.7;font-size:calc(11px * var(--wm-panel-effective-scale, 1));margin-top:-4px">${[registration, aircraftModel].filter(Boolean).join(' · ')}</div>` : ''}
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryFlight.altitude')}</span>
            <span class="stat-value">${flight.altitude > 0 ? `FL${Math.round(flight.altitude / 100)}` : t('popups.militaryFlight.ground')}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryFlight.speed')}</span>
            <span class="stat-value">${flight.speed} kts</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryFlight.heading')}</span>
            <span class="stat-value">${Math.round(flight.heading)}°</span>
          </div>
          ${climbRateStat}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryFlight.hexCode')}</span>
            <span class="stat-value">${hexCode}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${aircraftType}</span>
          </div>
          ${flight.squawk ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryFlight.squawk')}</span>
            <span class="stat-value">${squawk}</span>
          </div>
          ` : ''}
          ${enrichedStats}
        </div>
        ${flight.note ? `<p class="popup-description">${note}</p>` : ''}
${isFeatureAvailable('wingbitsEnrichment') ? `<div class="wingbits-live-section"><div class="wingbits-live-loading" style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));opacity:0.5;padding:4px 0">${t('popups.mapPopup.flight.loadingWingbits')}</div></div>` : ''}
        <div class="popup-attribution">${formatMilitaryFlightSource(flight.source)}</div>
      </div>
    `;
  }

  private getFlagEmoji(countryCode: string): string {
    if (!countryCode || countryCode.length !== 2) return '';
    const codePoints = countryCode
      .toUpperCase()
      .split('')
      .map(char => 127397 + char.charCodeAt(0));
    try {
      return String.fromCodePoint(...codePoints);
    } catch {
      return '';
    }
  }

  private static readonly OPERATOR_COUNTRY_MAP: Record<string, string> = {
    usn: 'US', usaf: 'US', usmc: 'US', usa: 'US', uscg: 'US',
    rn: 'GB', raf: 'GB',
    plan: 'CN', plaaf: 'CN',
    vks: 'RU', ruf: 'RU',
    faf: 'FR', fn: 'FR',
    gaf: 'DE',
    iaf: 'IL',
    jmsdf: 'JP',
    rokn: 'KR',
  };

  private getOperatorCountryCode(vessel: { operator: string; operatorCountry?: string }): string {
    return (vessel.operatorCountry ? nameToCountryCode(vessel.operatorCountry) : null)
      || MapPopup.OPERATOR_COUNTRY_MAP[vessel.operator]
      || '';
  }

  private formatCoord(lat: number, lon: number): string {
    const ns = lat >= 0 ? 'N' : 'S';
    const ew = lon >= 0 ? 'E' : 'W';
    return `${Math.abs(lat).toFixed(3)}°${ns}, ${Math.abs(lon).toFixed(3)}°${ew}`;
  }

  private renderClusterVesselItem(v: MilitaryVessel, index: number): string {
    const code = this.getOperatorCountryCode(v);
    const flag = code ? this.getFlagEmoji(code) : '';
    return `<button type="button" class="cluster-vessel-item" data-vessel-index="${index}">${flag ? `<span class="flag-icon-small">${flag}</span> ` : ''}${escapeHtml(v.name || `${t('popups.militaryVessel.vessel')} ${v.mmsi}`)} - ${escapeHtml(vesselTypeLabel(v))}</button>`;
  }

  private renderMilitaryVesselPopup(vessel: MilitaryVessel, fromGroup = false): string {
    const operatorLabels: Record<string, string> = {
      usn: 'US Navy',
      uscg: 'US Coast Guard',
      rn: 'Royal Navy',
      fn: 'French Navy',
      plan: 'Chinese navy',
      ruf: 'Russian Navy',
      jmsdf: 'Japan Maritime SDF',
      rokn: 'ROK Navy',
      other: t('popups.unknown'),
    };
    const typeLabels: Record<string, string> = {
      carrier: 'Aircraft Carrier',
      destroyer: 'Destroyer',
      frigate: 'Frigate',
      submarine: 'Submarine',
      amphibious: 'Amphibious',
      patrol: 'Patrol',
      auxiliary: 'Auxiliary',
      research: 'Research',
      icebreaker: 'Icebreaker',
      special: 'Special',
      unknown: t('popups.unknown'),
    };

    const darkWarning = vessel.isDark
      ? `<span class="popup-badge high">${t('popups.militaryVessel.aisDark')}</span>`
      : '';

    const dataSourceBadge = vessel.usniSource
      ? `<span class="popup-badge" style="background:rgba(255,170,50,0.15);border:1px solid rgba(255,170,50,0.5);color:#ffaa44;">${t('popups.militaryVessel.estPosition')}</span>`
      : `<span class="popup-badge" style="background:rgba(68,255,136,0.15);border:1px solid rgba(68,255,136,0.5);color:#44ff88;">${t('popups.militaryVessel.aisLive')}</span>`;

    // USNI deployment status badge
    const deploymentBadge = vessel.usniDeploymentStatus && vessel.usniDeploymentStatus !== 'unknown'
      ? `<span class="popup-badge ${vessel.usniDeploymentStatus === 'deployed' ? 'high' : vessel.usniDeploymentStatus === 'underway' ? 'elevated' : 'low'}">${escapeHtml(statusLabel(vessel.usniDeploymentStatus.replace('-', ' ')))}</span>`
      : '';

    // Show AIS ship type when military type is unknown
    const displayType = vesselTypeLabel(vessel, typeLabels);
    const badgeType = vesselTypeLabel(vessel).toUpperCase();
    const vesselName = escapeHtml(vessel.name || `${t('popups.militaryVessel.vessel')} ${vessel.mmsi}`);
    const vesselOperator = escapeHtml(operatorLabels[vessel.operator] || countryLabel(vessel.operatorCountry) || t('popups.unknown'));
    const vesselTypeText = escapeHtml(displayType);
    const vesselBadgeType = escapeHtml(badgeType);
    const vesselMmsi = escapeHtml(vessel.mmsi || '—');
    const vesselHull = vessel.hullNumber ? escapeHtml(vessel.hullNumber) : '';
    const vesselNote = vessel.note ? escapeHtml(vessel.note) : '';

    const countryCode = this.getOperatorCountryCode(vessel);
    const flagEmoji = countryCode ? this.getFlagEmoji(countryCode) : '';

    const lastSeenStr = vessel.lastAisUpdate
      ? `${new Date(vessel.lastAisUpdate).toLocaleString(getLocale())}${vessel.aisGapMinutes ? ` (${t('popups.timeAgo.m', { count: vessel.aisGapMinutes })})` : ''}`
      : t('popups.unknown');

    const recentTrack = vessel.track && vessel.track.length > 0
      ? `<div class="popup-section">
          <details>
            <summary>${t('popups.militaryVessel.recentTracking')}</summary>
            <div class="popup-section-content">
              <div class="vessel-history-list">
                ${vessel.track.slice(-5).reverse().map((tp, i) => `
                  <div class="vessel-history-item">
                    <span class="history-point">${this.formatCoord(tp[0], tp[1])}</span>
                    ${i === 0 ? `<span class="history-tag">${t('popups.militaryVessel.lastReport')}</span>` : ''}
                  </div>
                `).join('')}
              </div>
            </div>
          </details>
        </div>`
      : '';

    const usniIntel = (vessel.usniActivityDescription || vessel.usniRegion || vessel.usniStrikeGroup) ? `
      <div class="popup-section usni-intel-section">
        <div class="section-header usni">
          <span class="section-label">${t('popups.militaryVessel.usniIntel')}</span>
        </div>
        <div class="usni-intel-content">
          ${vessel.usniStrikeGroup ? `<div class="usni-field"><strong>${t('popups.militaryVessel.strikeGroup')}:</strong> ${escapeHtml(vessel.usniStrikeGroup)}</div>` : ''}
          ${vessel.usniRegion ? `<div class="usni-field"><strong>${t('popups.militaryVessel.region')}:</strong> ${escapeHtml(vessel.usniRegion)}</div>` : ''}
          ${vessel.usniActivityDescription ? `<p class="usni-description">${escapeHtml(vessel.usniActivityDescription)}</p>` : ''}
          ${vessel.usniArticleUrl && sanitizeUrl(vessel.usniArticleUrl) ? `
            <div class="usni-source-row">
              <a href="${sanitizeUrl(vessel.usniArticleUrl)}" target="_blank" rel="noopener noreferrer" class="usni-link">
                ${t('popups.militaryVessel.usniSource')} ${vessel.usniArticleDate ? `(${new Date(vessel.usniArticleDate).toLocaleDateString(getLocale())})` : ''}
              </a>
            </div>
          ` : ''}
        </div>
      </div>
    ` : '';

    return `
      <div class="popup-header military-vessel ${vessel.operator}">
        <div class="popup-title-row">
          <span class="popup-title">${vesselName}</span>
          ${vessel.hullNumber ? `<span class="hull-badge">${vesselHull}</span>` : ''}
        </div>
        <div class="popup-badges">
          ${darkWarning}
          ${dataSourceBadge}
          ${deploymentBadge}
          <span class="popup-badge elevated">${vesselBadgeType}</span>
        </div>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        ${fromGroup ? `<button type="button" class="popup-back">← ${t('popups.militaryCluster.backToGroup')}</button>` : ''}
        <div class="popup-subtitle">
          ${flagEmoji ? `<span class="flag-icon">${flagEmoji}</span>` : ''}
          <span class="operator-label">${vesselOperator}</span>
        </div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${vesselTypeText}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryVessel.speed')}</span>
            <span class="stat-value">${vessel.usniSource ? t('popups.unknown') : `${vessel.speed} kts`}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryVessel.heading')}</span>
            <span class="stat-value">${vessel.usniSource ? t('popups.unknown') : `${Math.round(vessel.heading)}°`}</span>
          </div>
          ${vessel.mmsi ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryVessel.mmsi')}</span>
            <span class="stat-value">${vesselMmsi}</span>
          </div>
          ` : ''}
          ${vessel.nearChokepoint ? `
          <div class="popup-stat warning">
            <span class="stat-label">${t('popups.militaryVessel.nearChokepoint')}</span>
            <span class="stat-value">${escapeHtml(vessel.nearChokepoint)}</span>
          </div>
          ` : ''}
          ${vessel.nearBase ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryVessel.nearBase')}</span>
            <span class="stat-value">${escapeHtml(vessel.nearBase)}</span>
          </div>
          ` : ''}
          <div class="popup-stat full-width">
            <span class="stat-label">${t('popups.militaryVessel.lastSeen')}</span>
            <span class="stat-value">${lastSeenStr}</span>
          </div>
        </div>

        ${usniIntel}
        ${recentTrack}

        ${vessel.note ? `<p class="popup-description">${vesselNote}</p>` : ''}
        ${vessel.isDark ? `<p class="popup-description alert">${t('popups.militaryVessel.darkDescription')}</p>` : ''}
        ${vessel.usniSource ? `<p class="popup-description" style="opacity:0.7;font-size:0.85em">${t('popups.militaryVessel.approximatePosition')}</p>` : ''}
        ${vessel.usniArticleUrl && !usniIntel && sanitizeUrl(vessel.usniArticleUrl) ? `<div class="popup-attribution"><a href="${sanitizeUrl(vessel.usniArticleUrl)}" target="_blank" rel="noopener noreferrer">${t('popups.militaryVessel.usniSource')}${vessel.usniArticleDate ? ` (${new Date(vessel.usniArticleDate).toLocaleDateString(getLocale())})` : ''}</a></div>` : ''}
      </div>
    `;
  }

  private renderMilitaryFlightClusterPopup(cluster: MilitaryFlightCluster): string {
    const activityLabels: Record<string, string> = {
      exercise: t('popups.militaryCluster.flightActivity.exercise'),
      patrol: t('popups.militaryCluster.flightActivity.patrol'),
      transport: t('popups.militaryCluster.flightActivity.transport'),
      unknown: t('popups.militaryCluster.flightActivity.unknown'),
    };
    const activityColors: Record<string, string> = {
      exercise: 'high',
      patrol: 'elevated',
      transport: 'low',
      unknown: 'low',
    };

    const activityType = cluster.activityType || 'unknown';
    const clusterName = escapeHtml(cluster.name);
    const activityTypeLabel = escapeHtml(activityType.toUpperCase());
    const dominantOperator = cluster.dominantOperator ? escapeHtml(cluster.dominantOperator.toUpperCase()) : '';
    const flightSummary = cluster.flights
      .slice(0, 5)
      .map(f => `<div class="cluster-flight-item">${escapeHtml(f.callsign)} - ${escapeHtml(f.aircraftType)}</div>`)
      .join('');
    const moreFlights = cluster.flightCount > 5
      ? `<div class="cluster-more">${t('popups.militaryCluster.moreAircraft', { count: String(cluster.flightCount - 5) })}</div>`
      : '';

    return `
      <div class="popup-header military-cluster">
        <span class="popup-title">${clusterName}</span>
        <span class="popup-badge ${activityColors[activityType] || 'low'}">${t('popups.militaryCluster.aircraftCount', { count: String(cluster.flightCount) })}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${activityLabels[activityType] || t('popups.militaryCluster.flightActivity.unknown')}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryCluster.aircraft')}</span>
            <span class="stat-value">${cluster.flightCount}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryCluster.activity')}</span>
            <span class="stat-value">${activityTypeLabel}</span>
          </div>
          ${cluster.dominantOperator ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryCluster.primary')}</span>
            <span class="stat-value">${dominantOperator}</span>
          </div>
          ` : ''}
        </div>
        <div class="popup-section">
          <span class="section-label">${t('popups.militaryCluster.trackedAircraft')}</span>
          <div class="cluster-flights">
            ${flightSummary}
            ${moreFlights}
          </div>
        </div>
      </div>
    `;
  }

  private renderMilitaryVesselClusterPopup(cluster: MilitaryVesselCluster): string {
    const activityLabels: Record<string, string> = {
      exercise: t('popups.militaryCluster.vesselActivity.exercise'),
      deployment: t('popups.militaryCluster.vesselActivity.deployment'),
      patrol: t('popups.militaryCluster.vesselActivity.patrol'),
      transit: t('popups.militaryCluster.vesselActivity.transit'),
      unknown: t('popups.militaryCluster.vesselActivity.unknown'),
    };
    const activityColors: Record<string, string> = {
      exercise: 'high',
      deployment: 'high',
      patrol: 'elevated',
      transit: 'low',
      unknown: 'low',
    };

    const activityType = cluster.activityType || 'unknown';
    const clusterName = escapeHtml(cluster.name);
    const activityTypeLabel = escapeHtml(activityType.toUpperCase());
    const region = cluster.region ? escapeHtml(cluster.region) : '';

    const opCounts: Record<string, number> = {};
    cluster.vessels.forEach(v => { opCounts[v.operator] = (opCounts[v.operator] || 0) + 1; });
    const dominantOp = Object.entries(opCounts).sort((a, b) => b[1] - a[1])[0]?.[0];
    const dominantCode = dominantOp ? (MapPopup.OPERATOR_COUNTRY_MAP[dominantOp] || '') : '';
    const dominantFlag = dominantCode ? this.getFlagEmoji(dominantCode) : '';

    const visibleVessels = cluster.vessels
      .slice(0, 5)
      .map((v, index) => this.renderClusterVesselItem(v, index))
      .join('');
    const hiddenVessels = cluster.vessels.length > 5
      ? cluster.vessels
          .slice(5)
          .map((v, index) => this.renderClusterVesselItem(v, index + 5))
          .join('')
      : '';
    const hiddenCount = cluster.vessels.length - 5;
    const moreLabel = escapeHtml(t('popups.militaryCluster.moreVessels', { count: String(hiddenCount) }));
    const lessLabel = escapeHtml(t('popups.militaryCluster.showLess'));
    const vesselSummary = hiddenVessels
      ? `${visibleVessels}<div class="cluster-vessels-hidden" style="display:none">${hiddenVessels}</div>`
        + `<button type="button" class="cluster-toggle" data-more="${moreLabel}" data-less="${lessLabel}">${moreLabel}</button>`
      : visibleVessels;

    return `
      <div class="popup-header military-cluster">
        <span class="popup-title">${clusterName}</span>
        <span class="popup-badge ${activityColors[activityType] || 'low'}">${t('popups.militaryCluster.vesselsCount', { count: String(cluster.vesselCount) })}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${dominantFlag ? `<span class="flag-icon">${dominantFlag}</span> ` : ''}${activityLabels[activityType] || t('popups.militaryCluster.vesselActivity.unknown')}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryCluster.vessels')}</span>
            <span class="stat-value">${cluster.vesselCount}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.militaryCluster.activity')}</span>
            <span class="stat-value">${activityTypeLabel}</span>
          </div>
          ${cluster.region ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.region')}</span>
            <span class="stat-value">${region}</span>
          </div>
          ` : ''}
        </div>
        <div class="popup-section">
          <span class="section-label">${t('popups.militaryCluster.trackedVessels')}</span>
          <div class="cluster-vessels">
            ${vesselSummary}
          </div>
        </div>
      </div>
    `;
  }

  private sanitizeClassToken(value: string | undefined, fallback = 'unknown'): string {
    const token = String(value || '').trim().replace(/[^A-Za-z0-9_-]/g, '').replace(/^[^A-Za-z_]/, '');
    return token || fallback;
  }

  private renderNaturalEventPopup(event: NaturalEvent): string {
    const categoryColors: Record<string, string> = {
      severeStorms: 'high',
      wildfires: 'high',
      volcanoes: 'high',
      earthquakes: 'elevated',
      floods: 'elevated',
      landslides: 'elevated',
      drought: 'medium',
      dustHaze: 'low',
      snow: 'low',
      tempExtremes: 'elevated',
      seaLakeIce: 'low',
      waterColor: 'low',
      manmade: 'elevated',
    };
    const icon = getNaturalEventIcon(event.category);
    const severityClass = categoryColors[event.category] || 'low';
    const categoryClass = this.sanitizeClassToken(event.category, 'manmade');
    const timeAgo = this.getTimeAgo(event.date);

    return `
      <div class="popup-header nat-event ${categoryClass}">
        <span class="popup-icon">${icon}</span>
        <span class="popup-title">${escapeHtml(event.categoryTitle.toUpperCase())}</span>
        <span class="popup-badge ${severityClass}">${event.closed ? t('popups.naturalEvent.closed') : t('popups.naturalEvent.active')}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(event.title)}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.naturalEvent.reported')}</span>
            <span class="stat-value">${timeAgo}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${event.lat.toFixed(2)}°, ${event.lon.toFixed(2)}°</span>
          </div>
          ${event.magnitude ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.magnitude')}</span>
            <span class="stat-value">${event.magnitude}${event.magnitudeUnit ? ` ${escapeHtml(event.magnitudeUnit)}` : ''}</span>
          </div>
          ` : ''}
          ${event.sourceName ? `
          <div class="popup-stat">
            <span class="stat-label">${t('popups.source')}</span>
            <span class="stat-value">${escapeHtml(event.sourceName)}</span>
          </div>
          ` : ''}
        </div>
        ${event.stormName || event.windKt || event.agencyObservations?.length ? this.renderTcDetails(event) : ''}
        ${event.description && !event.windKt ? `<p class="popup-description">${escapeHtml(event.description)}</p>` : ''}
        ${event.sourceUrl ? `<a href="${sanitizeUrl(event.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="popup-link">${escapeHtml(t('popups.naturalEvent.viewOnSource', { source: event.sourceName || t('popups.source') }))} →</a>` : ''}
        <div class="popup-attribution">${t('popups.naturalEvent.attribution')}</div>
      </div>
    `;
  }

  private renderTcDetails(event: NaturalEvent): string {
    const TC_COLORS: Record<number, string> = {
      0: '#5ebaff', 1: '#00faf4', 2: '#ffffcc', 3: '#ffe775', 4: '#ffc140', 5: '#ff6060',
    };
    const cat = event.stormCategory ?? 0;
    const color = TC_COLORS[cat] || TC_COLORS[0];
    const catLabel = event.classification || (cat > 0 ? `Category ${cat}` : t('popups.naturalEvent.tropicalSystem'));
    const agencyObservations = event.agencyObservations ?? [];
    const agencyObservationRows = agencyObservations.map((observation) => {
      const wind = observation.windKt != null
        ? `${observation.windKt} kt${observation.windAveragingPeriodMinutes ? ` (${t('popups.mapPopup.natural.minuteMean', { count: observation.windAveragingPeriodMinutes })})` : ''}`
        : t('popups.mapPopup.natural.windNotReported');
      const name = observation.sourceName || observation.agency;
      const agencyId = observation.agencyId ? ` · ${observation.agencyId}` : '';
      const status = observation.status ? ` · ${observation.status}` : '';
      return `<div class="popup-stat" style="grid-column: 1 / -1"><span class="stat-label">${escapeHtml(name)}${escapeHtml(agencyId)}</span><span class="stat-value">${escapeHtml(wind + status)}</span></div>`;
    }).join('');

    return `
      <div class="popup-stats">
        ${event.stormName ? `
        <div class="popup-stat" style="grid-column: 1 / -1">
          <span class="stat-label">${t('popups.naturalEvent.storm')}</span>
          <span class="stat-value">${escapeHtml(event.stormName)}</span>
        </div>` : ''}
        <div class="popup-stat">
          <span class="stat-label">${t('popups.naturalEvent.classification')}</span>
          <span class="stat-value" style="color: ${color}">${escapeHtml(catLabel)}</span>
        </div>
        ${event.windKt != null ? `
        <div class="popup-stat">
          <span class="stat-label">${t('popups.naturalEvent.maxWind')}</span>
          <span class="stat-value">${event.windKt} kt (${Math.round(event.windKt * 1.15078)} mph)</span>
        </div>` : ''}
        ${event.windAveragingPeriodMinutes != null ? `
        <div class="popup-stat">
          <span class="stat-label">${t('popups.mapPopup.natural.windAverage')}</span>
          <span class="stat-value">${t('popups.mapPopup.natural.minuteMean', { count: event.windAveragingPeriodMinutes })}</span>
        </div>` : ''}
        ${event.canonicalId ? `
        <div class="popup-stat">
          <span class="stat-label">${t('popups.mapPopup.natural.canonicalMatch')}</span>
          <span class="stat-value">${escapeHtml(event.matchingConfidence || t('popups.mapPopup.natural.agencyIdentifier'))}</span>
        </div>` : ''}
        ${event.pressureMb != null ? `
        <div class="popup-stat">
          <span class="stat-label">${t('popups.naturalEvent.pressure')}</span>
          <span class="stat-value">${event.pressureMb} mb</span>
        </div>` : ''}
        ${event.movementSpeedKt != null ? `
        <div class="popup-stat">
          <span class="stat-label">${t('popups.naturalEvent.movement')}</span>
          <span class="stat-value">${event.movementDir != null ? event.movementDir + '° at ' : ''}${event.movementSpeedKt} kt</span>
        </div>` : ''}
        ${agencyObservations.length > 0 ? `
        <div class="popup-stat" style="grid-column: 1 / -1">
          <span class="stat-label">${t('popups.mapPopup.natural.agencyObservations')}</span>
          <span class="stat-value">${agencyObservations.length}</span>
        </div>
        ${agencyObservationRows}` : ''}
      </div>
    `;
  }

  private renderPortPopup(port: Port): string {
    const typeLabels: Record<string, string> = {
      container: t('popups.port.types.container'),
      oil: t('popups.port.types.oil'),
      lng: t('popups.port.types.lng'),
      naval: t('popups.port.types.naval'),
      mixed: t('popups.port.types.mixed'),
      bulk: t('popups.port.types.bulk'),
    };
    const typeColors: Record<string, string> = {
      container: 'elevated',
      oil: 'high',
      lng: 'high',
      naval: 'elevated',
      mixed: 'normal',
      bulk: 'low',
    };
    const typeIcons: Record<string, string> = {
      container: '🏭',
      oil: '🛢️',
      lng: '🔥',
      naval: '⚓',
      mixed: '🚢',
      bulk: '📦',
    };

    const rankSection = port.rank
      ? `<div class="popup-stat"><span class="stat-label">${t('popups.port.worldRank')}</span><span class="stat-value">#${port.rank}</span></div>`
      : '';

    return `
      <div class="popup-header port ${escapeHtml(port.type)}">
        <span class="popup-icon">${typeIcons[port.type] || '🚢'}</span>
        <span class="popup-title">${escapeHtml(port.name.toUpperCase())}</span>
        <span class="popup-badge ${typeColors[port.type] || 'normal'}">${typeLabels[port.type] || escapeHtml(statusLabel(port.type))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(countryLabel(port.country))}</div>
        <div class="popup-stats">
          ${rankSection}
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${typeLabels[port.type] || escapeHtml(statusLabel(port.type))}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${port.lat.toFixed(2)}°, ${port.lon.toFixed(2)}°</span>
          </div>
        </div>
        <p class="popup-description">${escapeHtml(port.note)}</p>
      </div>
    `;
  }

  private renderSpaceportPopup(port: Spaceport): string {
    const statusColors: Record<string, string> = {
      'active': 'elevated',
      'construction': 'high',
      'inactive': 'low',
    };
    const statusLabels: Record<string, string> = {
      'active': t('popups.spaceport.status.active'),
      'construction': t('popups.spaceport.status.construction'),
      'inactive': t('popups.spaceport.status.inactive'),
    };

    return `
      <div class="popup-header spaceport ${port.status}">
        <span class="popup-icon">🚀</span>
        <span class="popup-title">${escapeHtml(port.name.toUpperCase())}</span>
        <span class="popup-badge ${statusColors[port.status] || 'normal'}">${statusLabels[port.status] || escapeHtml(statusLabel(port.status))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(port.operator)} • ${escapeHtml(countryLabel(port.country))}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.spaceport.launchActivity')}</span>
            <span class="stat-value">${escapeHtml(port.launches.toUpperCase())}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${port.lat.toFixed(2)}°, ${port.lon.toFixed(2)}°</span>
          </div>
        </div>
        <p class="popup-description">${t('popups.spaceport.description')}</p>
      </div>
    `;
  }

  private renderMineralPopup(mine: CriticalMineralProject): string {
    const statusColors: Record<string, string> = {
      'producing': 'elevated',
      'development': 'high',
      'exploration': 'low',
    };
    const statusLabels: Record<string, string> = {
      'producing': t('popups.mineral.status.producing'),
      'development': t('popups.mineral.status.development'),
      'exploration': t('popups.mineral.status.exploration'),
    };

    // Icon based on mineral type
    const icon = mine.mineral === 'Lithium' ? '🔋' : mine.mineral === 'Rare Earths' ? '🧲' : '💎';

    return `
      <div class="popup-header mineral ${mine.status}">
        <span class="popup-icon">${icon}</span>
        <span class="popup-title">${escapeHtml(mine.name.toUpperCase())}</span>
        <span class="popup-badge ${statusColors[mine.status] || 'normal'}">${statusLabels[mine.status] || escapeHtml(statusLabel(mine.status))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(t('popups.mineral.projectSubtitle', { mineral: mine.mineral.toUpperCase() }))}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.operator')}</span>
            <span class="stat-value">${escapeHtml(mine.operator)}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.country')}</span>
            <span class="stat-value">${escapeHtml(countryLabel(mine.country))}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.coordinates')}</span>
            <span class="stat-value">${mine.lat.toFixed(2)}°, ${mine.lon.toFixed(2)}°</span>
          </div>
        </div>
        <p class="popup-description">${escapeHtml(mine.significance)}</p>
      </div>
    `;
  }

  private renderStockExchangePopup(exchange: StockExchangePopupData): string {
    const tierLabel = exchange.tier.toUpperCase();
    const tierClass = exchange.tier === 'mega' ? 'high' : exchange.tier === 'major' ? 'medium' : 'low';

    return `
      <div class="popup-header exchange">
        <span class="popup-title">${escapeHtml(exchange.shortName)}</span>
        <span class="popup-badge ${tierClass}">${tierLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(exchange.name)}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(exchange.city)}, ${escapeHtml(countryLabel(exchange.country))}</span>
          </div>
          ${exchange.marketCap ? `<div class="popup-stat"><span class="stat-label">${t('popups.stockExchange.marketCap')}</span><span class="stat-value">$${exchange.marketCap}T</span></div>` : ''}
          ${exchange.tradingHours ? `<div class="popup-stat"><span class="stat-label">${t('popups.tradingHours')}</span><span class="stat-value">${escapeHtml(exchange.tradingHours)}</span></div>` : ''}
        </div>
        ${exchange.description ? `<p class="popup-description">${escapeHtml(exchange.description)}</p>` : ''}
      </div>
    `;
  }

  private renderFinancialCenterPopup(center: FinancialCenterPopupData): string {
    const typeLabel = escapeHtml((lookupLabel('popups.financialCenter.types', center.type) ?? center.type).toLocaleUpperCase(getCurrentLanguageTag()));

    return `
      <div class="popup-header financial-center">
        <span class="popup-title">${escapeHtml(center.name)}</span>
        <span class="popup-badge">${typeLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(center.city)}, ${escapeHtml(countryLabel(center.country))}</span>
          </div>
          ${center.gfciRank ? `<div class="popup-stat"><span class="stat-label">${t('popups.financialCenter.gfciRank')}</span><span class="stat-value">#${center.gfciRank}</span></div>` : ''}
        </div>
        ${center.specialties && center.specialties.length > 0 ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.financialCenter.specialties')}</span>
            <div class="popup-tags">
              ${center.specialties.map(s => `<span class="popup-tag">${escapeHtml(s)}</span>`).join('')}
            </div>
          </div>
        ` : ''}
        ${center.description ? `<p class="popup-description">${escapeHtml(center.description)}</p>` : ''}
      </div>
    `;
  }

  private renderCentralBankPopup(bank: CentralBankPopupData): string {
    const typeLabel = bank.type.toUpperCase();

    return `
      <div class="popup-header central-bank">
        <span class="popup-title">${escapeHtml(bank.shortName)}</span>
        <span class="popup-badge">${typeLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-subtitle">${escapeHtml(bank.name)}</div>
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(bank.city)}, ${escapeHtml(countryLabel(bank.country))}</span>
          </div>
          ${bank.currency ? `<div class="popup-stat"><span class="stat-label">${t('popups.centralBank.currency')}</span><span class="stat-value">${escapeHtml(bank.currency)}</span></div>` : ''}
        </div>
        ${bank.description ? `<p class="popup-description">${escapeHtml(bank.description)}</p>` : ''}
      </div>
    `;
  }

  private renderCommodityHubPopup(hub: CommodityHubPopupData): string {
    const typeLabel = escapeHtml((lookupLabel('popups.commodityHub.types', hub.type) ?? hub.type).toLocaleUpperCase(getCurrentLanguageTag()));

    return `
      <div class="popup-header commodity-hub">
        <span class="popup-title">${escapeHtml(hub.name)}</span>
        <span class="popup-badge">${typeLabel}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(hub.city)}, ${escapeHtml(countryLabel(hub.country))}</span>
          </div>
        </div>
        ${hub.commodities && hub.commodities.length > 0 ? `
          <div class="popup-section">
            <span class="section-label">${t('popups.commodityHub.commodities')}</span>
            <div class="popup-tags">
              ${hub.commodities.map(c => `<span class="popup-tag">${escapeHtml(c)}</span>`).join('')}
            </div>
          </div>
        ` : ''}
        ${hub.description ? `<p class="popup-description">${escapeHtml(hub.description)}</p>` : ''}
      </div>
    `;
  }

  private normalizeSeverity(s: string): 'high' | 'medium' | 'low' {
    const v = (s || '').trim().toLowerCase();
    if (v === 'high') return 'high';
    if (v === 'medium') return 'medium';
    return 'low';
  }

  private renderIranEventPopup(event: IranEventPopupData): string {
    const severity = this.normalizeSeverity(event.severity);
    const timeAgo = event.timestamp ? this.getTimeAgo(new Date(event.timestamp)) : '';
    const safeUrl = sanitizeUrl(event.sourceUrl);

    const relatedHtml = event.relatedEvents && event.relatedEvents.length > 0 ? `
        <div class="popup-section">
          <span class="section-label">${t('popups.iranEvent.relatedEvents')}</span>
          <ul class="cluster-list">
            ${event.relatedEvents.map(r => {
      const rSev = this.normalizeSeverity(r.severity);
      const rTime = r.timestamp ? this.getTimeAgo(new Date(r.timestamp)) : '';
      const rTitle = r.title.length > 60 ? r.title.slice(0, 60) + '…' : r.title;
      return `<li class="cluster-item"><span class="popup-badge ${rSev}">${escapeHtml(severityLabel(rSev))}</span> ${escapeHtml(rTitle)}${rTime ? ` <span style="color:var(--text-muted);font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${escapeHtml(rTime)}</span>` : ''}</li>`;
    }).join('')}
          </ul>
        </div>` : '';

    return `
      <div class="popup-header iranEvent ${severity}">
        <span class="popup-title">${escapeHtml(event.title)}</span>
        <span class="popup-badge ${severity}">${escapeHtml(severityLabel(severity))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.type')}</span>
            <span class="stat-value">${escapeHtml(event.category)}</span>
          </div>
          ${event.locationName ? `<div class="popup-stat">
            <span class="stat-label">${t('popups.location')}</span>
            <span class="stat-value">${escapeHtml(event.locationName)}</span>
          </div>` : ''}
          ${timeAgo ? `<div class="popup-stat">
            <span class="stat-label">${t('popups.time')}</span>
            <span class="stat-value">${escapeHtml(timeAgo)}</span>
          </div>` : ''}
        </div>
        ${this.renderReservoirSiteContext(event.latitude, event.longitude, `${event.title} ${event.category} ${event.locationName}`)}
        ${relatedHtml}
        ${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer nofollow" class="popup-link">${t('popups.source')} →</a>` : ''}
      </div>
    `;
  }

  private renderGpsJammingPopup(data: GpsJammingPopupData): string {
    const isHigh = data.level === 'high';
    const badgeClass = isHigh ? 'critical' : 'medium';
    const headerColor = isHigh ? '#ff5050' : '#ffb432';
    return `
      <div class="popup-header" style="background:${headerColor}">
        <span class="popup-title">${t('popups.gpsJamming.title')}</span>
        <span class="popup-badge ${badgeClass}">${escapeHtml(severityLabel(data.level))}</span>
        <button class="popup-close" aria-label="${t('common.close')}">×</button>
      </div>
      <div class="popup-body">
        <div class="popup-stats">
          <div class="popup-stat">
            <span class="stat-label">${t('popups.gpsJamming.navPerformance')}</span>
            <span class="stat-value">${Number(data.pct).toFixed(1)}%</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.gpsJamming.samples')}</span>
            <span class="stat-value">${data.affectedAircraft}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.gpsJamming.aircraft')}</span>
            <span class="stat-value">${data.totalAircraft}</span>
          </div>
          <div class="popup-stat">
            <span class="stat-label">${t('popups.gpsJamming.h3Hex')}</span>
            <span class="stat-value" style="font-size:calc(10px * var(--wm-panel-effective-scale, 1))">${escapeHtml(data.h3)}</span>
          </div>
        </div>
      </div>
    `;
  }
}

function formatRadiationSources(observation: RadiationObservation): string {
  const uniqueSources = [...new Set(observation.contributingSources)];
  return uniqueSources.length > 0 ? uniqueSources.join(' + ') : observation.source;
}

function formatRadiationConfidence(confidence: RadiationObservation['confidence']): string {
  switch (confidence) {
    case 'high':
      return 'High';
    case 'medium':
      return 'Medium';
    default:
      return 'Low';
  }
}
