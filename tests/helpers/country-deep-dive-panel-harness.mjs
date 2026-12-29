import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBrowserEnvironment } from './runtime-config-panel-harness.mjs';
import { MiniNode } from './mini-dom.mts';
import { createTempDir, removeTempDir } from './temp-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..', '..');
const entry = resolve(root, 'src/components/CountryDeepDivePanel.ts');
const compiledBundleCache = new Map();
let sharedBundleDir = null;
let bundleImportSeq = 0;

process.on('exit', () => {
  if (sharedBundleDir) removeTempDir(sharedBundleDir);
});

function snapshotGlobal(name) {
  return {
    exists: Object.prototype.hasOwnProperty.call(globalThis, name),
    value: globalThis[name],
  };
}

function restoreGlobal(name, snapshot) {
  if (snapshot.exists) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: snapshot.value,
    });
    return;
  }
  delete globalThis[name];
}

function defineGlobal(name, value) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
}

async function compileCountryDeepDivePanelBundle(resilienceWidgetMode) {
  const resilienceWidgetStub = resilienceWidgetMode === 'import-reject'
    ? `
      throw new Error('synthetic resilience widget chunk failure');
      export class ResilienceWidget {}
    `
    : resilienceWidgetMode === 'constructor-throw'
      ? `
        export class ResilienceWidget {
          constructor() {
            throw new Error('synthetic resilience widget constructor failure');
          }
        }
      `
      : resilienceWidgetMode === 'get-element-throw'
        ? `
          const state = globalThis.__wmCountryDeepDiveTestState;
          export class ResilienceWidget {
            constructor(code) {
              this.code = code;
              this.destroyCount = 0;
              this.energyMixData = null;
              state.widgets.push(this);
            }
            setEnergyMix(data) {
              this.energyMixData = data;
            }
            getElement() {
              throw new Error('synthetic resilience widget getElement failure');
            }
            destroy() {
              this.destroyCount += 1;
            }
          }
        `
      : `
        const state = globalThis.__wmCountryDeepDiveTestState;
        export class ResilienceWidget {
          constructor(code) {
            this.code = code;
            this.destroyCount = 0;
            this.energyMixData = null;
            this.element = document.createElement('section');
            this.element.className = 'resilience-widget-stub';
            this.element.setAttribute('data-country-code', code);
            this.element.textContent = 'Resilience ' + code;
            state.widgets.push(this);
          }
          setEnergyMix(data) {
            this.energyMixData = data;
          }
          getElement() {
            return this.element;
          }
          destroy() {
            this.destroyCount += 1;
          }
        }
      `;

  const stubModules = new Map([
    ['feeds-stub', `
      export function getSourcePropagandaRisk(sourceName) {
        const sourceProvenance = globalThis.__wmCountryDeepDiveTestState.sourceProvenance;
        return sourceProvenance[sourceName]?.riskProfile
          ?? { risk: 'unknown', note: 'Provenance not yet reviewed — do not treat as independent journalism' };
      }
      export function getSourceTier(sourceName) {
        return globalThis.__wmCountryDeepDiveTestState.sourceProvenance[sourceName]?.tier ?? 4;
      }
      export function declaredSourceTier(sourceName) {
        return globalThis.__wmCountryDeepDiveTestState.sourceProvenance[sourceName]?.tier ?? null;
      }
      export function getSourceType(sourceName) {
        return globalThis.__wmCountryDeepDiveTestState.sourceProvenance[sourceName]?.type ?? 'unknown';
      }
      export function computeCredibilityScore() { return 50; }
      export function resolveTelegramSourceName(value) { return value; }
      export function resolveRegisteredTelegramSourceName(value) { return value; }
      export function getSourceTierBadgeTitle(sourceType) {
        if (sourceType === 'wire') return 'Wire Service - Highest reliability';
        if (sourceType === 'gov') return 'Official Government Source';
        if (sourceType === 'unknown') return 'Source type not yet reviewed';
        return 'News source';
      }
      export {
        PERSPECTIVE_LABEL_CAVEAT,
        composeProvenanceSummary,
        describePropagandaBadge,
        getProvenanceFacts,
      } from ${JSON.stringify(resolve(root, 'shared/source-provenance.ts'))};
    `],
    ['country-geometry-stub', `
      export function getCountryCentroid() {
        return null;
      }
      export const ME_STRIKE_BOUNDS = [];
    `],
    ['i18n-stub', `
      export function getCurrentLanguageTag() { return 'en'; }
      export function getLocale() { return 'en-US'; }
      export function t(key, params) {
        if (params && typeof params.count === 'number') {
          return key + ':' + params.count;
        }
        return key;
      }
    `],
    ['related-assets-stub', `
      export function getNearbyInfrastructure() {
        return [];
      }
      export function getCountryInfrastructure() {
        return [];
      }
      export function haversineDistanceKm() {
        return 0;
      }
    `],
    ['sanitize-stub', `
      export function validateUrl(value) {
        if (!value) return '';
        try {
          const parsed = new URL(value, 'https://example.com');
          return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value : '';
        } catch {
          return '';
        }
      }
      export const sanitizeUrl = validateUrl;
      export function escapeHtml(value) { return value ?? ''; }
      export function safeHtmlToString(value) { return String(value ?? ''); }
    `],
    ['intel-brief-stub', `
      export function formatIntelBrief(value) { return value; }
      export function renderBriefEvidenceFooter(items, options = {}) {
        if (!items || !items.length) return '';
        return '<details class="' + (options.className ?? '') + '">' + items.map((item) => item.id + ' ' + item.label).join('; ') + '</details>';
      }
    `],
    ['export-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export function countryEvidenceMarkdownArtifact(data) {
        state.evidenceExports.push(data);
        return { filename: 'fixture.md', mimeType: 'text/markdown;charset=utf-8', content: JSON.stringify(data) };
      }
    `],
    ['utils-stub', `
      export function getCSSColor() { return '#44ff88'; }
      export function isMobileDevice() { return globalThis.__wmCountryDeepDiveTestState.mobile === true; }
      export function showToast(msg) { globalThis.__wmCountryDeepDiveTestState.toasts.push(msg); }
      export function createCircuitBreaker() { return { execute: (fn) => fn() }; }
      export function loadFromStorage() { return null; }
      export function saveToStorage() {}
    `],
    ['country-flag-stub', `export function toFlagEmoji(code, fallback = '🌍') { return code ? ':' + code + ':' : fallback; }`],
    ['ports-stub', `export const PORTS = [];`],
    ['trade-routes-stub', `export function getChokepointRoutes() { return []; } export const TRADE_ROUTES = [];`],
    ['geo-stub', `export const STRATEGIC_WATERWAYS = [];`],
    ['analytics-stub', `export function trackGateHit(feature) { globalThis.__wmCountryDeepDiveTestState.gateHits.push(feature); }
      export function trackCountryHistoryAction() {} export function trackCountryHistoryUpsellClick() {}
      export function trackSoftWallShown() {} export function trackSoftWallCta() {} export function trackSoftWallDismissed() {} export function trackSoftWallSignup() {} export function normalizeSoftWallTrigger(t) { return t; }`],
    ['chokepoint-registry-stub', `export const CHOKEPOINT_REGISTRY = [];`],
    ['supplier-route-risk-stub', `
      export function computeAlternativeSuppliers(exporters) {
        return exporters.map(e => ({ ...e, risk: { riskLevel: 'safe', unknownReason: null, transitChokepoints: [], maxDisruptionScore: null, recommendation: '', routeIds: [], exporterIso2: e.partnerIso2, importerIso2: '' }, safeAlternative: null }));
      }
      export function computeSupplierRouteRisk() {
        return { riskLevel: 'safe', unknownReason: null, transitChokepoints: [], maxDisruptionScore: null, recommendation: '', routeIds: [], exporterIso2: '', importerIso2: '' };
      }
      export function chokepointScoreEvidence() {
        return { scores: new Map(), current: false };
      }
    `],
    ['supply-chain-stub', `
      export function fetchMultiSectorExposure() { return Promise.resolve([]); }
      export const SEEDED_HS2_CODES = [];
      export function fetchBypassOptions() { return Promise.resolve({ corridors: [] }); }
      export function getCountryChokepointIndex() { return null; }
      export function fetchChokepointStatus() { return Promise.resolve({ chokepoints: [], fetchedAt: '', upstreamUnavailable: false }); }
      export function fetchMultiSectorCostShock(code, chokepoint, days, options) {
        const state = globalThis.__wmCountryDeepDiveTestState;
        return new Promise(resolve => {
          state.costShockRequests.push({ code, chokepoint, days, signal: options?.signal, resolve });
          if (!state.deferCostShock) resolve({ iso2: code, chokepointId: chokepoint, closureDays: days, warRiskTier: 'WAR_RISK_TIER_UNSPECIFIED', sectors: [], totalAddedCost: 0, fetchedAt: '', unavailableReason: '' });
        });
      }
      export const HS2_SHORT_LABELS = { '27': 'Energy', '84': 'Machinery', '85': 'Electronics', '87': 'Vehicles', '30': 'Pharma', '72': 'Iron & Steel', '39': 'Plastics', '29': 'Chemicals', '10': 'Cereals', '62': 'Apparel' };
    `],
    ['runtime-stub', `
      export function toApiUrl(path) { return path; }
      export function isDesktopRuntime() { return false; }
      export function getConfiguredWebApiBaseUrl() { return ''; }
    `],
    ['intelligence-client-stub', `
      export class IntelligenceServiceClient {}
    `],
    ['panel-gating-stub', `
      export function hasPremiumAccess() { return globalThis.__wmCountryDeepDiveTestState.premiumAccess; }
      export function getPanelGateReason() { return 'none'; }
      export function readPremiumAccessGrant() { return globalThis.__wmCountryDeepDiveTestState.premiumGrant; }
      export function readClientEntitlementBelief() { return globalThis.__wmCountryDeepDiveTestState.entitlementBelief; }
    `],
    ['auth-state-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export function getAuthState() { return { user: null }; }
      export function subscribeAuthState(callback) {
        state.authListeners.add(callback);
        callback(getAuthState());
        return () => state.authListeners.delete(callback);
      }
    `],
    ['entitlements-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export function isEntitled() { return state.premiumAccess; }
      export function getEntitlementState() { return null; }
      export function onEntitlementChange(callback) {
        state.entitlementListeners.add(callback);
        return () => state.entitlementListeners.delete(callback);
      }
    `],
    ['resilience-service-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export async function getFoodStocks() {
        return { commodities: [], unavailable: true };
      }
      export async function getDemographicsCapability(options) {
        state.demographicsCalls.push({
          countryCode: options.countryCode,
          hasSignal: options.signal instanceof AbortSignal,
        });
        // Held open and deliberately not wired to the signal: models a read the
        // panel supersedes without aborting it.
        if (state.demographicsMode === 'deferred') {
          return new Promise((resolve, reject) => {
            state.demographicsPending.push({ countryCode: options.countryCode, resolve, reject });
          });
        }
        return { ...state.demographicsResponse, countryCode: options.countryCode };
      }
    `],
    ['scorecard-service-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export async function getFiveFactorScorecard(countryCode, signal) {
        const scorecardMode = state.scorecardMode;
        state.scorecardCalls.push({
          countryCode,
          hasSignal: signal instanceof AbortSignal,
        });
        if (scorecardMode === 'reject') throw new Error('synthetic scorecard failure');
        // The generated service clients throw ApiError, which carries the HTTP
        // status on \`statusCode\`. Synthetic values only — never a captured body.
        if (scorecardMode === 'denied' || scorecardMode === 'forbidden') {
          const error = new Error('Request failed with status ' + (scorecardMode === 'denied' ? 401 : 403));
          error.name = 'ApiError';
          error.statusCode = scorecardMode === 'denied' ? 401 : 403;
          error.body = '';
          throw error;
        }
        // A 403 the gateway never produced: the hosting platform refused the
        // request upstream of our code and answered with its own HTML page.
        if (scorecardMode === 'platform-blocked') {
          const error = new Error('Request failed with status 403');
          error.name = 'ApiError';
          error.statusCode = 403;
          error.body = '<!DOCTYPE html><html lang="en"><head><title>Synthetic block page</title></head></html>';
          throw error;
        }
        if (scorecardMode === 'timeout') {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const error = new Error('synthetic scorecard timeout');
          error.name = 'TimeoutError';
          throw error;
        }
        if (scorecardMode === 'deferred' || scorecardMode === 'deferred-ignore-abort') {
          return new Promise((resolve, reject) => {
            const pending = { countryCode, resolve, reject };
            state.scorecardPending.push(pending);
            if (scorecardMode === 'deferred') {
              signal.addEventListener('abort', () => {
                const error = new Error('synthetic scorecard abort');
                error.name = 'AbortError';
                reject(error);
              }, { once: true });
            }
          });
        }
        return state.scorecardResponse;
      }
    `],
    ['resilience-widget-stub', resilienceWidgetStub],
    ['sentry-defer-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export function enqueueSentryCall(fn) {
        fn({
          addBreadcrumb(breadcrumb) {
            state.sentryBreadcrumbs.push(breadcrumb);
          },
          captureException(error, context) {
            state.sentryExceptions.push({ error, context });
          },
          captureMessage(message, context) {
            state.sentryMessages.push({ message, context });
          },
          setUser(user) {
            state.sentryUser = user;
          },
        });
      }
    `],
    ['overlay-history-stub', `
      const state = globalThis.__wmCountryDeepDiveTestState;
      export const overlayHistory = {
        open(id, closeFromHistory) {
          state.historyEntry = { id, closeFromHistory };
        },
        close(id) {
          if (state.historyEntry?.id === id) state.historyEntry = null;
        }
      };
    `],
  ]);

  stubModules.set('atlas-detail-stub', `
    export class PipelineStatusPanel {
      constructor() { throw new Error('Hosted Atlas details require the compiled iframe fixture'); }
    }
    export { PipelineStatusPanel as StorageFacilityMapPanel, PipelineStatusPanel as FuelShortagePanel };
  `);

  const aliasMap = new Map([
    ['./PipelineStatusPanel', 'atlas-detail-stub'],
    ['./StorageFacilityMapPanel', 'atlas-detail-stub'],
    ['./FuelShortagePanel', 'atlas-detail-stub'],
    ['@/config/feeds', 'feeds-stub'],
    ['@/config/source-provenance', 'feeds-stub'],
    ['@/services/country-geometry', 'country-geometry-stub'],
    ['@/services/i18n', 'i18n-stub'],
    ['@/services/related-assets', 'related-assets-stub'],
    ['@/utils/sanitize', 'sanitize-stub'],
    ['@/utils/format-intel-brief', 'intel-brief-stub'],
    ['@/utils/export', 'export-stub'],
    ['@/utils', 'utils-stub'],
    ['@/utils/country-flag', 'country-flag-stub'],
    ['@/config/ports', 'ports-stub'],
    ['@/config/trade-routes', 'trade-routes-stub'],
    ['@/config/geo', 'geo-stub'],
    ['@/services/analytics', 'analytics-stub'],
    ['@/config/chokepoint-registry', 'chokepoint-registry-stub'],
    ['@/utils/supplier-route-risk', 'supplier-route-risk-stub'],
    ['@/services/supply-chain', 'supply-chain-stub'],
    ['./ResilienceWidget', 'resilience-widget-stub'],
    ['@/components/ResilienceWidget', 'resilience-widget-stub'],
    ['@/services/runtime', 'runtime-stub'],
    ['@/generated/client/worldmonitor/intelligence/v1/service_client', 'intelligence-client-stub'],
    ['@/services/panel-gating', 'panel-gating-stub'],
    ['@/services/auth-state', 'auth-state-stub'],
    ['@/services/entitlements', 'entitlements-stub'],
    ['@/services/resilience', 'resilience-service-stub'],
    ['@/services/scorecard', 'scorecard-service-stub'],
    ['@/bootstrap/sentry-defer', 'sentry-defer-stub'],
    ['@/utils/overlay-history', 'overlay-history-stub'],
  ]);

  const plugin = {
    name: 'country-deep-dive-test-stubs',
    setup(buildApi) {
      buildApi.onResolve({ filter: /.*/ }, (args) => {
        const target = aliasMap.get(args.path);
        return target ? { path: target, namespace: 'stub' } : null;
      });

      buildApi.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
        contents: stubModules.get(args.path),
        loader: 'js',
        resolveDir: root,
      }));
    },
  };

  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    write: false,
    loader: { '.css': 'text' },
    plugins: [plugin],
  });

  if (!sharedBundleDir) sharedBundleDir = createTempDir('wm-country-deep-dive-');
  const outfile = join(sharedBundleDir, `CountryDeepDivePanel.${resilienceWidgetMode}.bundle.mjs`);
  writeFileSync(outfile, result.outputFiles[0].text, 'utf8');
  return pathToFileURL(outfile).href;
}

async function loadCountryDeepDivePanel(options = {}) {
  const resilienceWidgetMode = options.resilienceWidgetMode ?? 'success';
  let bundleUrlPromise = compiledBundleCache.get(resilienceWidgetMode);
  if (!bundleUrlPromise) {
    bundleUrlPromise = compileCountryDeepDivePanelBundle(resilienceWidgetMode);
    compiledBundleCache.set(resilienceWidgetMode, bundleUrlPromise);
  }
  const bundleUrl = await bundleUrlPromise;
  const mod = await import(`${bundleUrl}?s=${bundleImportSeq++}`);
  return {
    CountryDeepDivePanel: mod.CountryDeepDivePanel,
    cleanupBundle() {},
  };
}

export async function createCountryDeepDivePanelHarness(options = {}) {
  const originalGlobals = {
    document: snapshotGlobal('document'),
    window: snapshotGlobal('window'),
    localStorage: snapshotGlobal('localStorage'),
    requestAnimationFrame: snapshotGlobal('requestAnimationFrame'),
    cancelAnimationFrame: snapshotGlobal('cancelAnimationFrame'),
    navigator: snapshotGlobal('navigator'),
    location: snapshotGlobal('location'),
    HTMLElement: snapshotGlobal('HTMLElement'),
    HTMLButtonElement: snapshotGlobal('HTMLButtonElement'),
    Node: snapshotGlobal('Node'),
  };
  const browserEnvironment = createBrowserEnvironment();
  const state = {
    widgets: [],
    sentryBreadcrumbs: [],
    sentryExceptions: [],
    sentryMessages: [],
    demographicsCalls: [],
    demographicsPending: [],
    scorecardCalls: [],
    scorecardPending: [],
    costShockRequests: [],
    sourceProvenance: options.sourceProvenance ?? {},
    demographicsResponse: options.demographicsResponse ?? {
      countryCode: '',
      available: false,
      fetchedAt: '',
      stages: [],
    },
    demographicsMode: options.demographicsMode ?? 'success',
    scorecardResponse: options.scorecardResponse ?? {
      unavailable: true,
      unavailableReason: 'snapshot-unavailable',
    },
    scorecardMode: options.scorecardMode ?? 'success',
    mobile: options.mobile === true,
    deferCostShock: options.deferCostShock === true,
    premiumAccess: options.premiumAccess === true,
    // Which arm of hasPremiumAccess granted access, and what the client itself
    // believes about the plan. Defaults mirror the common case (a signed-in Pro
    // whose entitlement snapshot has landed) so existing cases are unaffected;
    // a denial test overrides them to model a browser-local grant.
    premiumGrant: options.premiumGrant ?? (options.premiumAccess === true ? 'pro_user' : 'none'),
    entitlementBelief: options.entitlementBelief ?? { entitlementTier: null, authRole: null },
    authListeners: new Set(),
    entitlementListeners: new Set(),
    sentryUser: undefined,
    evidenceExports: [],
    gateHits: [],
    toasts: [],
    historyEntry: null,
    forwardHistoryEntry: null,
  };

  defineGlobal('document', browserEnvironment.document);
  defineGlobal('window', browserEnvironment.window);
  defineGlobal('localStorage', browserEnvironment.localStorage);
  defineGlobal('requestAnimationFrame', browserEnvironment.requestAnimationFrame);
  defineGlobal('cancelAnimationFrame', browserEnvironment.cancelAnimationFrame);
  defineGlobal('navigator', browserEnvironment.window.navigator);
  defineGlobal('location', browserEnvironment.window.location);
  defineGlobal('HTMLElement', browserEnvironment.HTMLElement);
  defineGlobal('HTMLButtonElement', browserEnvironment.HTMLButtonElement);
  defineGlobal('Node', MiniNode);
  globalThis.__wmCountryDeepDiveTestState = state;

  let CountryDeepDivePanel;
  let cleanupBundle;
  try {
    ({ CountryDeepDivePanel, cleanupBundle } = await loadCountryDeepDivePanel(options));
  } catch (error) {
    delete globalThis.__wmCountryDeepDiveTestState;
    restoreGlobal('document', originalGlobals.document);
    restoreGlobal('window', originalGlobals.window);
    restoreGlobal('localStorage', originalGlobals.localStorage);
    restoreGlobal('requestAnimationFrame', originalGlobals.requestAnimationFrame);
    restoreGlobal('cancelAnimationFrame', originalGlobals.cancelAnimationFrame);
    restoreGlobal('navigator', originalGlobals.navigator);
    restoreGlobal('location', originalGlobals.location);
    restoreGlobal('HTMLElement', originalGlobals.HTMLElement);
    restoreGlobal('HTMLButtonElement', originalGlobals.HTMLButtonElement);
    restoreGlobal('Node', originalGlobals.Node);
    throw error;
  }

  function createPanel(download = async () => ({ state: 'attempted' })) {
    return new CountryDeepDivePanel(null, undefined, download);
  }

  function getPanelRoot() {
    return browserEnvironment.document.getElementById('country-deep-dive-panel');
  }

  function cleanup() {
    cleanupBundle();
    delete globalThis.__wmCountryDeepDiveTestState;
    restoreGlobal('document', originalGlobals.document);
    restoreGlobal('window', originalGlobals.window);
    restoreGlobal('localStorage', originalGlobals.localStorage);
    restoreGlobal('requestAnimationFrame', originalGlobals.requestAnimationFrame);
    restoreGlobal('cancelAnimationFrame', originalGlobals.cancelAnimationFrame);
    restoreGlobal('navigator', originalGlobals.navigator);
    restoreGlobal('location', originalGlobals.location);
    restoreGlobal('HTMLElement', originalGlobals.HTMLElement);
    restoreGlobal('HTMLButtonElement', originalGlobals.HTMLButtonElement);
    restoreGlobal('Node', originalGlobals.Node);
  }

  return {
    createPanel,
    document: browserEnvironment.document,
    getPanelRoot,
    getWidgets() {
      return state.widgets;
    },
    getSentryBreadcrumbs() {
      return state.sentryBreadcrumbs;
    },
    getSentryExceptions() {
      return state.sentryExceptions;
    },
    getSentryMessages() {
      return state.sentryMessages;
    },
    getDemographicsCalls() {
      return state.demographicsCalls;
    },
    rejectDemographics(index, error = new Error('synthetic demographics failure')) {
      state.demographicsPending[index]?.reject(error);
    },
    getPendingDemographics() {
      return state.demographicsPending;
    },
    getScorecardCalls() {
      return state.scorecardCalls;
    },
    getCostShockRequests() {
      return state.costShockRequests;
    },
    resolveScorecard(index, response) {
      state.scorecardPending[index]?.resolve(response);
    },
    rejectScorecard(index, error = new Error('synthetic scorecard failure')) {
      state.scorecardPending[index]?.reject(error);
    },
    getPendingScorecards() {
      return state.scorecardPending;
    },
    setPremiumAccess(value, source = 'entitlement') {
      state.premiumAccess = value === true;
      const listeners = source === 'auth' ? state.authListeners : state.entitlementListeners;
      for (const listener of [...listeners]) listener(source === 'auth' ? { user: null } : null);
    },
    getEvidenceExports() {
      return state.evidenceExports;
    },
    getGateHits() {
      return state.gateHits;
    },
    getToasts() {
      return state.toasts;
    },
    historyBack() {
      const entry = state.historyEntry;
      state.historyEntry = null;
      state.forwardHistoryEntry = entry;
      entry?.closeFromHistory('history');
      return entry?.id ?? null;
    },
    historyForward() {
      const entry = state.forwardHistoryEntry;
      state.forwardHistoryEntry = null;
      return entry?.id ?? null;
    },
    getHistoryEntry() {
      return state.historyEntry?.id ?? null;
    },
    cleanup,
  };
}
