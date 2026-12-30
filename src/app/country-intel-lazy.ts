import type { AppContext, AppModule } from '@/app/app-context';
import type { CountryBriefOpenOptions, CountryIntelManager } from '@/app/country-intel';
import { claimMapUrlCentre, orbitalMapViewFor, releaseMapUrlCentreOnUserMove, setOrbitalMapView } from '@/app/orbital-map-focus';
import { watchOrbitalEvidence, watchOrbitalRoute } from '@/app/orbital-route';
import { showMapContextMenu, type MapContextMenuItem } from '@/components/MapContextMenu';
import { MapLocateControl } from '@/components/MapLocateControl';
import { reportOpenFailure } from '@/services/open-failure';
import { getPanelDisplayName } from '@/services/panel-display-name';
import { trackCountrySelected } from '@/services/analytics';
import {
  getCountryNearCoordinates,
  isCountryGeometryLoaded,
  preloadCountryGeometry,
} from '@/services/country-geometry';
import { t } from '@/services/i18n';
import { copyText } from '@/utils/copy-text';
import { showToast as showGlobalToast } from '@/utils/toast';

/** Town scale: the share grid's 0.01° cell stays well inside the view. */
const LOCATE_ZOOM = 9;
// About 5 km: absorbs simplified coastlines without crossing a strait into the neighbour of an outline-less state like Singapore.
const LOCATE_COAST_TOLERANCE_DEG = 0.05;

/**
 * Thin startup proxy for CountryIntelManager.
 *
 * Wires the map click handler, context menu, locate control, and orbital map
 * watchers at boot without pulling country-intel.ts and its brief-only graph
 * (CountryBriefController, country-brief-source, related-assets, adjacency,
 * IMF data, etc.) into the deferred App chunk. The full manager loads on the
 * first Country Brief or Story open.
 */
export class CountryIntelLazyManager implements AppModule {
  private ctx: AppContext;
  private loaded: CountryIntelManager | null = null;
  private loading: Promise<CountryIntelManager | null> | null = null;
  private briefStateListener: ((state: { visible: boolean; maximized: boolean }) => void) | null = null;
  private locateControl: MapLocateControl | null = null;
  private orbitalRouteUnsubscribe: (() => void) | null = null;
  private orbitalEvidenceUnsubscribe: (() => void) | null = null;
  private orbitalMapFocusUnsubscribe: (() => void) | null = null;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
  }

  async init(): Promise<void> {
    this.setupMapHandlers();
    this.orbitalMapFocusUnsubscribe = setOrbitalMapView(orbitalMapViewFor(() => this.ctx.map));
    this.orbitalRouteUnsubscribe = watchOrbitalRoute(() => this.ctx.map);
    this.orbitalEvidenceUnsubscribe = watchOrbitalEvidence(() => this.ctx.map);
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
    this.loaded?.destroy();
    this.loaded = null;
    this.loading = null;
  }

  onBriefStateChange(cb: (state: { visible: boolean; maximized: boolean }) => void): void {
    this.briefStateListener = cb;
    if (this.loaded) {
      this.loaded.onBriefStateChange(cb);
    } else {
      this.ctx.countryBriefPage?.onStateChange?.(cb);
    }
  }

  refreshOpenBrief(): void {
    this.loaded?.refreshOpenBrief();
  }

  refreshOpenMilitaryActivity(): void {
    this.loaded?.refreshOpenMilitaryActivity();
  }

  refreshOpenTimeline(): void {
    this.loaded?.refreshOpenTimeline();
  }

  async openCountryBrief(lat: number, lon: number): Promise<void> {
    const manager = await this.ensureManager();
    if (!manager) return;
    return manager.openCountryBrief(lat, lon);
  }

  async openCountryBriefByCode(
    code: string,
    country: string,
    opts?: CountryBriefOpenOptions,
  ): Promise<void> {
    const manager = await this.ensureManager();
    if (!manager) return;
    return manager.openCountryBriefByCode(code, country, opts);
  }

  async openCountryStory(code: string, name: string): Promise<void> {
    const manager = await this.ensureManager();
    if (!manager) return;
    return manager.openCountryStory(code, name);
  }

  private async ensureManager(): Promise<CountryIntelManager | null> {
    if (this.ctx.isDestroyed) return null;
    if (this.loaded) return this.loaded;
    if (this.loading) return this.loading;
    this.loading = import('@/app/country-intel')
      .then(({ CountryIntelManager }) => {
        if (this.ctx.isDestroyed) return null;
        const manager = new CountryIntelManager(this.ctx);
        manager.initBriefListeners();
        if (this.briefStateListener) {
          manager.onBriefStateChange(this.briefStateListener);
        }
        this.loaded = manager;
        return manager;
      })
      .catch((err) => {
        this.loading = null;
        throw err;
      });
    return this.loading;
  }

  private handleOpenError(err: unknown): void {
    if (this.ctx.isDestroyed) return;
    console.error('[CountryBrief] Failed to open country brief:', err);
    showGlobalToast('Country brief failed to open. Please try again.');
  }

  private focusMapForBrief(): HTMLElement | null {
    const container = document.getElementById('mapContainer');
    if (!container) return null;
    if (!container.hasAttribute('tabindex')) container.tabIndex = -1;
    if (!container.hasAttribute('role')) container.setAttribute('role', 'group');
    if (!container.hasAttribute('aria-label')) container.setAttribute('aria-label', getPanelDisplayName('map'));
    container.focus({ preventScroll: true });
    this.ctx.countryBriefPage?.returnFocusTo?.(container);
    return container;
  }

  private openFromMap(open: (manager: CountryIntelManager) => Promise<void>): void {
    const target = this.focusMapForBrief();
    void this.ensureManager()
      .then((manager) => {
        if (!manager) return;
        return manager.openFromMapWithTarget(target, () => open(manager));
      })
      .catch((err) => this.handleOpenError(err));
  }

  private setupMapHandlers(): void {
    const map = this.ctx.map;
    if (!map) return;

    map.onCountryClicked((countryClick) => {
      if (countryClick.code && countryClick.name) {
        trackCountrySelected(countryClick.code, countryClick.name, 'map');
        this.openFromMap((m) => m.openCountryBriefByCode(countryClick.code!, countryClick.name!));
      } else {
        this.openFromMap((m) => m.openCountryBrief(countryClick.lat, countryClick.lon));
      }
    });

    map.onMapContextMenu((payload) => {
      const items: MapContextMenuItem[] = [];
      if (payload.countryCode && payload.countryName) {
        items.push({
          label: t('contextMenu.openCountryBrief'),
          action: () => this.openFromMap((m) => m.openCountryBriefByCode(payload.countryCode!, payload.countryName!)),
        });
      } else {
        items.push({
          label: t('contextMenu.openCountryBrief'),
          action: () => this.openFromMap((m) => m.openCountryBrief(payload.lat, payload.lon)),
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

    this.locateControl?.destroy();
    this.locateControl = new MapLocateControl({
      centre: (point) => {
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

  // The satellite sheet docks where the brief does and both close on Escape, so only one stays open.
  private closeBriefForSatelliteSheet(): void {
    if (this.ctx.countryBriefPage?.isVisible()) this.ctx.countryBriefPage.hide();
  }

  private async locatedActions(point: { lat: number; lon: number }): Promise<MapContextMenuItem[]> {
    const items: MapContextMenuItem[] = [];
    await preloadCountryGeometry();
    if (!isCountryGeometryLoaded()) throw new Error('country outlines unavailable');
    const country = getCountryNearCoordinates(point.lat, point.lon, LOCATE_COAST_TOLERANCE_DEG);
    if (country) items.push({
      label: t('contextMenu.openCountryBrief'),
      action: () => {
        void this.openCountryBriefByCode(country.code, country.name)
          .catch((err) => this.handleOpenError(err));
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
}
