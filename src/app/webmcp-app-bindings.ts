import type { AppContext } from '@/app/app-context';
import type { SearchManager } from '@/app/search-manager';
import type { PanelLayoutManager } from '@/app/panel-layout';
import type { EventHandlerManager } from '@/app/event-handlers';
import type { DataLoaderManager } from '@/app/data-loader';
import type { FreeTierGate } from '@/app/free-tier-gate';
import type { MapLayerRuntimeAvailability } from '@/services/map-layer-runtime-availability';
import {
  SITE_VARIANT,
  getEffectivePanelConfig,
  isPanelEntitled,
  countFreePanelCapUsage,
} from '@/config';
import { t } from '@/services/i18n';
import { getAuthState } from '@/services/auth-state';
import { hasPremiumAccess } from '@/services/panel-gating';
import { trackMapViewChange } from '@/services/analytics';
import {
  FREE_TIER_FOLLOW_LIMIT,
  addCountry,
  getFollowed,
  isFollowFeatureEnabled,
  isFollowed,
  removeCountry,
  serviceEntitlementState,
} from '@/services/followed-countries';
import {
  DashboardBindingError,
  raceWebMcpAbort,
  throwIfWebMcpAborted,
  type WebMcpAppBindings,
  type WebMcpExecutionOptions,
} from '@/services/webmcp';
import {
  applyWebMcpMissionPreset,
  applyWebMcpOpenAlerts,
  applyWebMcpOpenMissionPicker,
  applyWebMcpOpenSettings,
  applyWebMcpSwitchMonitor,
  getWebMcpDashboardContext,
  getWebMcpMapLayerCatalogSnapshot,
  listWebMcpDashboardPanels,
  listWebMcpMissionPresets,
  openWebMcpInvestigation,
  runWebMcpPinInvestigation,
  runWebMcpTripwireSubscription,
  runWebMcpVoteInvestigation,
} from '@/app/webmcp-dashboard';
import { getWebMcpAccessContext, openWebMcpSignIn } from '@/app/webmcp-access';
import { runDashboardActionBinding } from '@/app/dashboard-action-binding';
import { selectWebMcpPanelTab } from '@/app/webmcp-panel-tab-binding';
import { isCatalogPanelLive, waitUntilPanelLive } from '@/app/panel-enablement';
import { resolveCountryName } from '@/app/resolve-country-name';

export interface WebMcpAppBindingsHost {
  readonly state: AppContext;
  readonly panelLayout: PanelLayoutManager;
  readonly eventHandlers: EventHandlerManager;
  readonly dataLoader: DataLoaderManager;
  readonly freeTierGate: FreeTierGate;
  readonly lifecycleSignal: AbortSignal;
  getSearchManager(): SearchManager | null;
  ensureSearchManager(): Promise<SearchManager>;
  openWebMcpCountryBrief(code: string, country: string, execution?: WebMcpExecutionOptions): ReturnType<WebMcpAppBindings['openCountryBriefByCode']>;
  openSearch(options?: { throwOnFailure?: boolean; signal?: AbortSignal }): Promise<boolean>;
  waitForUiReady(signal?: AbortSignal): Promise<void>;
  waitForDashboardReady(requireMapRenderer?: boolean, signal?: AbortSignal): Promise<void>;
  getMapLayerRuntimeAvailability(): MapLayerRuntimeAvailability;
}

export type WebMcpLoadedAppBindings = Omit<Required<WebMcpAppBindings>, 'applyDashboardAction'> & {
  applyDashboardAction(
    action: unknown,
    execution?: WebMcpExecutionOptions,
    initialMapAuthorityToken?: number,
  ): ReturnType<NonNullable<WebMcpAppBindings['applyDashboardAction']>>;
};

export function createWebMcpAppBindings(host: WebMcpAppBindingsHost): WebMcpLoadedAppBindings {
  return {
    openCountryBriefByCode: (code, country, execution) => (
      host.openWebMcpCountryBrief(code, country, execution)
    ),
    resolveCountryName: (code) => resolveCountryName(code),
    openSearch: async (execution) => (
      host.openSearch({ throwOnFailure: true, signal: execution?.signal })
    ),
    getDashboardContext: async (execution) => {
      await host.waitForDashboardReady(true, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return getWebMcpDashboardContext(host.state, SITE_VARIANT);
    },
    listMapLayerCatalog: async (execution) => {
      await host.waitForDashboardReady(true, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return getWebMcpMapLayerCatalogSnapshot(
        host.state,
        SITE_VARIANT,
        hasPremiumAccess(getAuthState()),
        t,
        host.getMapLayerRuntimeAvailability(),
      );
    },
    listDashboardPanels: async (query, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return listWebMcpDashboardPanels(host.state, SITE_VARIANT, query, {
        isPanelAllowed: (panelId, config) => (
          isPanelEntitled(panelId, config, hasPremiumAccess(getAuthState()))
        ),
      });
    },
    switchMonitor: async (monitor, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return applyWebMcpSwitchMonitor(
        host.state,
        SITE_VARIANT,
        monitor,
        (variant) => host.eventHandlers.navigateToVisibleVariant(variant),
      );
    },
    openSettings: async (execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return applyWebMcpOpenSettings(host.state, SITE_VARIANT);
    },
    openAlerts: async (execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return applyWebMcpOpenAlerts(host.state, SITE_VARIANT);
    },
    applyDashboardAction: async (action, execution, initialMapAuthorityToken) => {
      let consumedInitialToken = false;
      return runDashboardActionBinding(host.state, action, {
        waitForUiReady: () => host.waitForDashboardReady(false, execution?.signal),
        waitForMapReady: () => host.waitForDashboardReady(true, execution?.signal),
        getMapAuthorityToken: () => {
          if (!consumedInitialToken && initialMapAuthorityToken !== undefined) {
            consumedInitialToken = true;
            return initialMapAuthorityToken;
          }
          return host.state.map?.getViewportAuthorityToken() ?? 0;
        },
        signal: execution?.signal,
        applierOptions: {
          getPanelConfig: (panelId) => getEffectivePanelConfig(panelId, SITE_VARIANT),
          isPanelAllowed: (panelId, config) => (
            isPanelEntitled(panelId, config, hasPremiumAccess(getAuthState()))
          ),
          hasPremiumAccess: () => hasPremiumAccess(getAuthState()),
          applyViewChange: (viewAction) => {
            if (viewAction.view) trackMapViewChange(viewAction.view);
          },
          getMapLayerRuntimeAvailability: host.getMapLayerRuntimeAvailability,
          applyLayerChange: (layer, enabled, source) => (
            host.eventHandlers.applyMapLayerChange(layer, enabled, source)
          ),
          requireMapModePersistence: true,
        },
        syncUrlStateNow: () => host.eventHandlers.syncUrlStateNow(),
      });
    },
    selectPanelTab: async (panelId, tab, execution) => (
      selectWebMcpPanelTab(host.state.panels, panelId, tab, {
        waitForUiReady: () => host.waitForDashboardReady(false, execution?.signal),
        prepareTab: (_selectedPanelId, selectedTab, signal) => (
          selectedTab === 'physical'
            ? host.dataLoader.loadPhysicalPremiumComparison(signal)
            : undefined
        ),
        signal: execution?.signal,
      })
    ),
    searchDashboard: async (query, scope, limit, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      let manager: SearchManager;
      try {
        manager = await raceWebMcpAbort(
          host.ensureSearchManager(),
          execution?.signal,
        );
        throwIfWebMcpAborted(execution?.signal);
      } catch (error) {
        if (host.state.isDestroyed) {
          throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
        }
        throw error;
      }
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      const result = await manager.searchDashboard(
        query,
        scope,
        limit,
        execution?.signal,
      );
      throwIfWebMcpAborted(execution?.signal);
      return result;
    },
    openSearchResult: async (resultKey, execution) => {
      const manager = host.getSearchManager();
      if (!manager) {
        return { ok: false, status: 'denied', reason: 'invalid_or_expired_key' } as const;
      }
      await host.waitForUiReady(execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return manager.openSearchResult(
        resultKey,
        () => host.waitForDashboardReady(true, execution?.signal),
        execution?.signal,
      );
    },
    applyDashboardTabAction: async (action, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return host.panelLayout.applyWebMcpTabAction(action);
    },
    setPanelEnabled: async (panelId, enabled, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      const result = host.eventHandlers.setPanelEnabledById(panelId, enabled);
      if (
        result.ok
        && result.changed
        && result.effectiveEnabled
        && typeof panelId === 'string'
        && panelId !== 'map'
      ) {
        try {
          await waitUntilPanelLive({
            isLive: () => isCatalogPanelLive(panelId, host.state.panels),
            signal: host.lifecycleSignal,
          });
        } catch (error) {
          if (host.state.isDestroyed || host.lifecycleSignal.aborted) {
            throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
          }
          throw error;
        }
      }
      return result;
    },
    listMissionPresets: async (query, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return listWebMcpMissionPresets(host.state, SITE_VARIANT, query, {
        hasPremium: hasPremiumAccess(getAuthState()),
        hasFocus: host.panelLayout.canFocus(),
        isPanelEntitled: (panelId) => {
          const config = host.state.panelSettings[panelId]
            ?? getEffectivePanelConfig(panelId, SITE_VARIANT);
          if (!config) return true;
          return isPanelEntitled(panelId, config, hasPremiumAccess(getAuthState()));
        },
      });
    },
    applyMissionPreset: async (presetId, execution) => {
      await host.waitForDashboardReady(true, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return applyWebMcpMissionPreset(host.state, SITE_VARIANT, presetId, {
        hasPremium: hasPremiumAccess(getAuthState()),
        hasFocus: host.panelLayout.canFocus(),
        isPanelEntitled: (panelId) => {
          const config = host.state.panelSettings[panelId]
            ?? getEffectivePanelConfig(panelId, SITE_VARIANT);
          if (!config) return true;
          return isPanelEntitled(panelId, config, hasPremiumAccess(getAuthState()));
        },
        apply: (id) => host.eventHandlers.applyMissionPresetForWebMcp(id),
      });
    },
    openMissionPicker: async (execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return applyWebMcpOpenMissionPicker(
        host.state,
        SITE_VARIANT,
        () => host.eventHandlers.openMissionPresetPickerForWebMcp(),
      );
    },
    listFollowedCountries: async (execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      const access = serviceEntitlementState();
      const countries = getFollowed();
      return {
        ok: true,
        enabled: isFollowFeatureEnabled(),
        countries,
        count: countries.length,
        access,
        limit: access === 'free' ? FREE_TIER_FOLLOW_LIMIT : null,
      };
    },
    setCountryFollowed: async (iso2, followed, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      if (typeof followed !== 'boolean') {
        return {
          ok: false,
          status: 'invalid',
          reason: 'malformed_arguments',
          message: 'followed must be a boolean.',
        };
      }
      const code = typeof iso2 === 'string' ? iso2.trim().toUpperCase() : '';
      const wasFollowed = isFollowed(code);
      const result = await (followed ? addCountry(code) : removeCountry(code));
      throwIfWebMcpAborted(execution?.signal);
      if (result.ok) {
        return {
          ok: true,
          status: wasFollowed === followed ? 'unchanged' : 'accepted',
          iso2: code,
          followed,
          message: wasFollowed === followed
            ? `Country ${code} already has the requested followed state.`
            : `Country ${code} followed state change was accepted.`,
        };
      }
      switch (result.reason) {
        case 'INVALID_INPUT':
          return {
            ok: false,
            status: 'invalid',
            reason: 'invalid_country',
            followed,
            message: 'iso2 must identify a supported country.',
          };
        case 'FREE_CAP':
          return {
            ok: false,
            status: 'denied',
            iso2: code,
            followed,
            reason: 'free_cap',
            limit: result.limit ?? FREE_TIER_FOLLOW_LIMIT,
            message: 'The free followed-country limit is already in use.',
          };
        case 'ENTITLEMENT_LOADING':
          return {
            ok: false,
            status: 'denied',
            iso2: code,
            followed,
            reason: 'entitlement_loading',
            message: 'Account access is still loading. Try again after it settles.',
          };
        case 'HANDOFF_PENDING':
          return {
            ok: false,
            status: 'denied',
            iso2: code,
            followed,
            reason: 'handoff_pending',
            message: 'Followed-country state is still syncing. Try again after it settles.',
          };
        case 'STORAGE_FULL':
          return {
            ok: false,
            status: 'denied',
            iso2: code,
            followed,
            reason: 'storage_full',
            message: 'The browser could not save the followed-country state.',
          };
        case 'DISABLED':
          return {
            ok: false,
            status: 'denied',
            iso2: code,
            followed,
            reason: 'disabled',
            message: 'Followed countries are not available on this dashboard.',
          };
      }
    },
    getPanelLayout: async (execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return host.panelLayout.getPanelLayoutSnapshot();
    },
    setPanelCollapsed: async (panelId, collapsed, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return host.panelLayout.applyWebMcpSetPanelCollapsed(panelId, collapsed);
    },
    movePanel: async (panelId, region, index, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return host.panelLayout.applyWebMcpMovePanel(panelId, region, index);
    },
    setPanelFullscreen: async (panelId, fullscreen, execution) => {
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return host.panelLayout.applyWebMcpSetPanelFullscreen(panelId, fullscreen);
    },
    getAccessContext: async (execution) => {
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return getWebMcpAccessContext({
        enabledPanelUsed: countFreePanelCapUsage(host.state.panelSettings),
        dashboardTabCount: host.panelLayout.getDashboardTabCount(),
        freeTierFallbackActive: host.freeTierGate.authSettleDeadlineExceeded,
      });
    },
    openSignIn: async (execution) => {
      throwIfWebMcpAborted(execution?.signal);
      if (host.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      return openWebMcpSignIn(execution?.signal);
    },
    openInvestigation: async (investigationId, execution) => {
      throwIfWebMcpAborted(execution?.signal);
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return openWebMcpInvestigation(host.state, investigationId, (id, opts) => {
        host.panelLayout.openInvestigationWarRoom(id, opts);
      });
    },
    pinInvestigationPanel: async (investigationId, pinned, confirmed, execution) => {
      throwIfWebMcpAborted(execution?.signal);
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return runWebMcpPinInvestigation(host.state, investigationId, pinned, confirmed, SITE_VARIANT, execution?.signal);
    },
    setInvestigationTripwireSubscription: async (investigationId, subscribed, confirmed, execution) => {
      throwIfWebMcpAborted(execution?.signal);
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return runWebMcpTripwireSubscription(host.state, investigationId, subscribed, confirmed, execution?.signal);
    },
    voteInvestigation: async (investigationId, verdict, confirmed, reasonCode, execution) => {
      throwIfWebMcpAborted(execution?.signal);
      await host.waitForDashboardReady(false, execution?.signal);
      throwIfWebMcpAborted(execution?.signal);
      return runWebMcpVoteInvestigation(host.state, investigationId, verdict, confirmed, reasonCode, execution?.signal);
    },
  };
}
