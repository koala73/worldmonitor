import { describe, it, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

import type { MapLayers, PanelConfig } from '../src/types/index.ts';
import {
  ALL_PANELS,
  DEFAULT_MAP_LAYERS,
  VARIANT_DEFAULTS,
  getEffectivePanelConfig,
  FREE_MAX_PANELS,
  countFreePanelCapUsage,
  restoreProGatedPanels,
} from '../src/config/panels.ts';
import {
  LAYER_REGISTRY,
  getAllowedLayerKeys,
  type MapVariant,
} from '../src/config/map-layer-definitions.ts';
import {
  MISSION_PRESET_DISMISSED_KEY,
  MISSION_PRESET_STORAGE_KEY,
  MISSION_PRESETS,
  applyMissionPresetToState,
  clearMissionPreset,
  dismissMissionPresetPrompt,
  filterMissionLayersForRenderer,
  getMissionPreset,
  getMissionPresetsForVariant,
  isMissionPresetAvailableForVariant,
  isMissionPresetPromptDismissed,
  isMissionPromptUrlEligible,
  loadStoredMissionPreset,
  onMissionPresetChange,
  resetMissionPresetState,
  saveMissionPreset,
} from '../src/services/mission-presets.ts';
import {
  getMissionCountryJumpOptions,
  getMissionPickerGroups,
} from '../src/components/mission-picker-popover.ts';
import { MARKET_WATCHLIST_STORAGE_KEY } from '../src/services/market-watchlist.ts';

class MemoryStorage {
  private store = new Map<string, string>();
  throwOnGet = false;
  throwOnSet = false;
  throwOnRemove = false;

  getItem(key: string): string | null {
    if (this.throwOnGet) throw new Error('blocked');
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw new Error('blocked');
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    if (this.throwOnRemove) throw new Error('blocked');
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

const VARIANTS: MapVariant[] = ['full', 'tech', 'finance', 'commodity', 'energy', 'happy'];

let originalLocalStorage: PropertyDescriptor | undefined;
let originalWindow: PropertyDescriptor | undefined;
let originalDocument: PropertyDescriptor | undefined;
let originalHistory: PropertyDescriptor | undefined;
let originalRequestAnimationFrame: PropertyDescriptor | undefined;
let originalCancelAnimationFrame: PropertyDescriptor | undefined;

type EventHandlerManagerCtor = new (ctx: unknown, callbacks: unknown) => {
  destroy(): void;
  syncUrlState(): void;
};

let EventHandlerManager: EventHandlerManagerCtor;
let cleanupEventHandlerBundle: (() => void) | null = null;

function defineLocalStorage(value: unknown): void {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value,
  });
}

class MiniElement extends EventTarget {
  id = '';
  className = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  textContent = '';
  children: MiniElement[] = [];
  parentElement: MiniElement | null = null;
  classList = {
    add: (...classes: string[]) => {
      const current = new Set(this.className.split(/\s+/).filter(Boolean));
      classes.forEach((name) => current.add(name));
      this.className = Array.from(current).join(' ');
    },
    remove: (...classes: string[]) => {
      const remove = new Set(classes);
      this.className = this.className
        .split(/\s+/)
        .filter((name) => name && !remove.has(name))
        .join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
    toggle: (name: string, force?: boolean) => {
      const has = this.classList.contains(name);
      const shouldAdd = force ?? !has;
      if (shouldAdd) this.classList.add(name);
      else this.classList.remove(name);
      return shouldAdd;
    },
  };
  private attributes = new Map<string, string>();
  private _innerHTML = '';

  constructor(
    readonly tagName: string,
    private readonly owner: MiniDocument,
  ) {
    super();
  }

  set innerHTML(value: string) {
    this._innerHTML = String(value);
    this.owner.unregisterDescendants(this);
    this.children = [];

    const buttonId = this._innerHTML.match(/id="([^"]+)"/)?.[1];
    if (buttonId) {
      const button = this.owner.createElement('button') as MiniElement;
      button.id = buttonId;
      button.className = this._innerHTML.match(/class="([^"]+)"/)?.[1] ?? '';
      button.textContent = this._innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      this.appendChild(button);
    }
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  appendChild(child: MiniElement): MiniElement {
    child.parentElement = this;
    this.children.push(child);
    this.owner.register(child);
    return child;
  }

  remove(): void {
    this.parentElement?.removeChild(this);
  }

  removeChild(child: MiniElement): MiniElement {
    this.children = this.children.filter((candidate) => candidate !== child);
    this.owner.unregister(child);
    child.parentElement = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'id') {
      if (this.id) this.owner.unregisterId(this.id);
      this.id = String(value);
      this.owner.register(this);
      return;
    }
    if (name === 'class') {
      this.className = String(value);
      return;
    }
    if (name.startsWith('data-')) {
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_match, char: string) => char.toUpperCase());
      this.dataset[key] = String(value);
    }
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return this.attributes.get(name) ?? null;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const matches: MiniElement[] = [];
    const visit = (node: MiniElement) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  focus(): void {
    this.owner.activeElement = this;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }

  get isConnected(): boolean {
    let node: MiniElement | null = this;
    while (node) {
      if (node === this.owner.body) return true;
      node = node.parentElement;
    }
    return false;
  }

  getBoundingClientRect(): { left: number; bottom: number } {
    return { left: 24, bottom: 48 };
  }

  get offsetHeight(): number {
    return 240;
  }
}

class MiniDocument extends EventTarget {
  body: MiniElement;
  activeElement: MiniElement | null = null;
  hidden = false;
  private byId = new Map<string, MiniElement>();

  constructor() {
    super();
    this.body = new MiniElement('body', this);
  }

  createElement(tagName: string): MiniElement {
    return new MiniElement(tagName.toUpperCase(), this);
  }

  getElementById(id: string): MiniElement | null {
    return this.byId.get(id) ?? null;
  }

  querySelector(selector: string): MiniElement | null {
    if (matchesSelector(this.body, selector)) return this.body;
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector: string): MiniElement[] {
    const matches: MiniElement[] = [];
    for (const part of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (matchesSelector(this.body, part)) matches.push(this.body);
      matches.push(...this.body.querySelectorAll(part));
    }
    return matches;
  }

  register(el: MiniElement): void {
    if (el.id) this.byId.set(el.id, el);
    el.children.forEach((child) => this.register(child));
  }

  unregister(el: MiniElement): void {
    if (el.id && this.byId.get(el.id) === el) this.byId.delete(el.id);
    el.children.forEach((child) => this.unregister(child));
  }

  unregisterId(id: string): void {
    this.byId.delete(id);
  }

  unregisterDescendants(el: MiniElement): void {
    el.children.forEach((child) => this.unregister(child));
  }
}

function matchesSelector(el: MiniElement, selector: string): boolean {
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  if (selector.startsWith('.')) return el.className.split(/\s+/).includes(selector.slice(1));
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const attr = selector.slice(1, -1);
    if (attr.startsWith('data-')) {
      const key = attr
        .slice(5)
        .replace(/-([a-z])/g, (_match, char: string) => char.toUpperCase());
      return Object.hasOwn(el.dataset, key);
    }
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

function defineBrowserGlobals(): MiniDocument {
  const document = new MiniDocument();
  const windowTarget = new EventTarget() as EventTarget & {
    document: MiniDocument;
    location: { origin: string; pathname: string; search: string; hash: string; href: string; hostname: string };
    innerWidth: number;
    innerHeight: number;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
    requestAnimationFrame: (cb: FrameRequestCallback) => number;
  };
  windowTarget.document = document;
  windowTarget.location = {
    origin: 'https://worldmonitor.test',
    pathname: '/',
    search: '',
    hash: '',
    href: 'https://worldmonitor.test/',
    hostname: 'worldmonitor.test',
  };
  windowTarget.innerWidth = 1440;
  windowTarget.innerHeight = 900;
  windowTarget.setTimeout = setTimeout;
  windowTarget.clearTimeout = clearTimeout;
  windowTarget.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  };

  Object.defineProperty(globalThis, 'window', { configurable: true, value: windowTarget });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      latestUrl: '',
      replaceState(_state: unknown, _unused: string, url?: string | URL | null) {
        this.latestUrl = url == null ? '' : String(url);
      },
    },
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: windowTarget.requestAnimationFrame,
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: () => undefined,
  });
  return document;
}

async function loadEventHandlerManager(): Promise<EventHandlerManagerCtor> {
  const tempDir = mkdtempSync(join(tmpdir(), 'mission-handler-test-'));
  const outfile = join(tempDir, 'event-handlers.mjs');
  // The URL-sync predicate is pure and lives beside its type, so the stub
  // re-exports the real one rather than carrying a copy that could drift.
  const urlStateModule = JSON.stringify(fileURLToPath(new URL('../src/utils/urlState.ts', import.meta.url)));
  const missionPickerPopoverModule = JSON.stringify(
    fileURLToPath(new URL('../src/components/mission-picker-popover.ts', import.meta.url)),
  );
  const stubs = new Map<string, string>([
    ['@/components/mission-picker-popover', `
      import {
        createMissionPickerPopover as realCreateMissionPickerPopover,
        getMissionCountryJumpOptions,
        getMissionPickerGroups,
      } from ${missionPickerPopoverModule};
      export { getMissionCountryJumpOptions, getMissionPickerGroups };
      export function createMissionPickerPopover(options) {
        const handle = realCreateMissionPickerPopover(options);
        globalThis.__missionPopoverCalls = globalThis.__missionPopoverCalls || [];
        globalThis.__missionPopoverCalls.push({ options, handle });
        return handle;
      }
    `],
    ['@/utils', `
      export { urlHasAsyncFlyTo, withMapCentreOf, withUrlFragment, withoutVariantScopedUrlState } from ${urlStateModule};
      export function buildMapUrl(baseUrl, state) {
        const url = new URL(baseUrl);
        if (state.center) {
          url.searchParams.set('lat', state.center.lat.toFixed(4));
          url.searchParams.set('lon', state.center.lon.toFixed(4));
        }
        url.searchParams.set('zoom', state.zoom.toFixed(2));
        url.searchParams.set('view', state.view);
        url.searchParams.set('timeRange', state.timeRange);
        const layers = Object.keys(state.layers).filter((key) => state.layers[key]);
        url.searchParams.set('layers', layers.length ? layers.join(',') : 'none');
        if (state.chokepoint) url.searchParams.set('chokepoint', state.chokepoint);
        return url.toString();
      }
      export function debounce(fn, delay) {
        let timer = null;
        const wrapped = () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(fn, delay);
        };
        wrapped.cancel = () => {
          if (timer) clearTimeout(timer);
          timer = null;
        };
        return wrapped;
      }
      export function saveToStorage(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
      }
      export function loadFromStorage(key, fallback) {
        try {
          const raw = localStorage.getItem(key);
          return raw == null ? fallback : JSON.parse(raw);
        } catch {
          return fallback;
        }
      }
      export function rssProxyUrl(url) { return url; }
      export function getCSSColor(_name, fallback) { return fallback || '#000000'; }
      export class ExportPanel {}
      export function getCurrentTheme() { return 'dark'; }
      export function setTheme() {}
      export function showToast(message, durationMs, action) {
        globalThis.__missionToastMessages = globalThis.__missionToastMessages || [];
        globalThis.__missionToastMessages.push(message);
        globalThis.__missionToastCalls = globalThis.__missionToastCalls || [];
        globalThis.__missionToastCalls.push({ message, durationMs, action });
      }
    `],
    ['@/utils/after-paint', `
      export function scheduleAfterFirstPaint(task) {
        globalThis.__missionAfterPaintTasks = globalThis.__missionAfterPaintTasks || [];
        globalThis.__missionAfterPaintTasks.push(task);
      }
    `],
    ['@/utils/dom-utils', `
      export function h(tagName, props, ...children) {
        const el = document.createElement(tagName);
        if (props && typeof props === 'object') {
          for (const [key, value] of Object.entries(props)) {
            if (key === 'className') el.className = String(value);
            else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
            else if (value !== false && value != null) el.setAttribute(key, String(value));
          }
        }
        for (const child of children.flat()) {
          if (child == null) continue;
          if (typeof child === 'string') {
            const text = document.createElement('span');
            text.textContent = child;
            el.appendChild(text);
          } else {
            el.appendChild(child);
          }
        }
        return el;
      }
      export function replaceChildren(el, ...children) {
        el.innerHTML = '';
        for (const child of children.flat()) {
          if (child == null) continue;
          if (typeof child === 'string') {
            const text = document.createElement('span');
            text.textContent = child;
            el.appendChild(text);
          } else {
            el.appendChild(child);
          }
        }
      }
      export function trustedHtml(html) { return String(html); }
      export function setTrustedHtml(el, html) { el.innerHTML = String(html); }
    `],
    ['@/utils/sanitize', 'export function escapeHtml(value) { return String(value); } export function safeHtmlToString(value) { return String(value); }'],
    ['@/services/agent-analytics-privacy', `
      const push = (name, args) => {
        globalThis.__missionAnalytics = globalThis.__missionAnalytics || [];
        globalThis.__missionAnalytics.push({ name, args });
      };
      export function suppressNextAgentPanelView(...args) { push('suppressNextAgentPanelView', args); }
      export function isAgentPanelViewSuppressed() { return false; }
      export function isAgentAnalyticsSuppressed() { return false; }
    `],
    ['@/services/analytics', `
      const push = (name, args) => {
        globalThis.__missionAnalytics = globalThis.__missionAnalytics || [];
        globalThis.__missionAnalytics.push({ name, args });
      };
      export function track(...args) { push('track', args); }
      export function trackPanelView(...args) { push('trackPanelView', args); }
      export function trackMissionPickerShown(...args) { push('trackMissionPickerShown', args); }
      export function trackMissionPickerDismissed(...args) { push('trackMissionPickerDismissed', args); }
      export function trackMissionSelected(...args) { push('trackMissionSelected', args); }
      export function trackVariantSwitch(...args) { push('trackVariantSwitch', args); }
      export function trackDashboardFirstInteraction(...args) { push('trackDashboardFirstInteraction', args); }
      export function replayPendingDashboardFirstInteraction() {}
      export function trackThemeChanged(...args) { push('trackThemeChanged', args); }
      export function trackMapViewChange(...args) { push('trackMapViewChange', args); }
      export function trackMapLayerToggle(...args) { push('trackMapLayerToggle', args); }
      export function trackPanelToggled(...args) { push('trackPanelToggled', args); }
      export function trackDownloadClicked(...args) { push('trackDownloadClicked', args); }
      export function trackGateHit(...args) { push('trackGateHit', args); }
      export function trackLayoutCustomized(...args) { push('trackLayoutCustomized', args); }
      export function trackSoftWallShown(...args) { push('trackSoftWallShown', args); }
      export function trackSoftWallCta(...args) { push('trackSoftWallCta', args); }
      export function trackSoftWallDismissed(...args) { push('trackSoftWallDismissed', args); }
      export function trackSoftWallSignup(...args) { push('trackSoftWallSignup', args); }
      export function normalizeSoftWallTrigger(t) { return t; }
    `],
    ['@/services', `
      export async function saveSnapshot() {}
    `],
    ['@/services/maritime', `
      export function isAisConfigured() {
        return globalThis.__missionAisConfigured !== false;
      }
      export function initAisStream() {
        globalThis.__missionAis = globalThis.__missionAis || [];
        globalThis.__missionAis.push('init');
      }
      export function disconnectAisStream() {
        globalThis.__missionAis = globalThis.__missionAis || [];
        globalThis.__missionAis.push('disconnect');
      }
    `],
    ['@/services/data-freshness', `
      export const dataFreshness = {
        setEnabled() {},
        setMapLayerEnabled(source, enabled) {
          globalThis.__missionFreshness = globalThis.__missionFreshness || [];
          globalThis.__missionFreshness.push([source, enabled]);
        },
      };
    `],
    ['@/services/i18n', "export function t(key) { return key; } export function getCurrentLanguage() { return 'en'; } export function getLocale() { return 'en-US'; }"],
    ['@/services/widget-store', 'export function deleteWidget(){} export function getWidget(){ return null; } export function saveWidget(){} export function isProUser(){ return globalThis.__missionIsProUser === true; } export function isProTierResolved(){ return globalThis.__missionIsProTierResolved === true; }'],
    ['@/services/panel-gating', 'export const PanelGateReason = { NONE: "none", ANONYMOUS: "anonymous", FREE_TIER: "free_tier", PAYMENT_ON_HOLD: "payment_on_hold", RENEWAL_PENDING: "renewal_pending", RENEWAL_FAILED: "renewal_failed", LAPSED: "lapsed" }; export function hasPremiumAccess(){ return globalThis.__missionHasPremium === true; } export function resolveGateAction(){ return () => {}; }'],
    ['@/services/mcp-store', 'export function deleteMcpPanel(){} export function getMcpPanel(){ return null; } export function saveMcpPanel(){}'],
    ['@/services/runtime', 'export function isDesktopRuntime(){ return false; }'],
    ['@/services/tauri-bridge', 'export async function invokeTauri(){ return null; } export function hasTauriInvokeBridge(){ return false; }'],
    ['@/services/gps-interference', 'export function getCachedGpsInterference(){ return null; }'],
    ['@/services/ml-worker', 'export const mlWorker = {};'],
    ['@/services/auth-state', 'export function getAuthState(){ return { user: { role: "pro" } }; } export function subscribeAuthState(){ return () => {}; }'],
    ['@/services/tv-mode', 'export class TvModeController { constructor(){} toggle(){} updatePanelKeys(){} get active(){ return false; } }'],
    ['@/components', `
      export class PlaybackControl { onSnapshot(){} getElement(){ return document.createElement('div'); } }
      export class StatusPanel {}
      export class PizzIntIndicator {}
      export class LlmStatusIndicator {}
      export class PredictionPanel { renderPredictions(){} }
    `],
    ['@/components/PlaybackControl', 'export class PlaybackControl { onSnapshot(){} getElement(){ return document.createElement("div"); } }'],
    ['@/components/StatusPanel', 'export class StatusPanel {}'],
    ['@/components/PizzIntIndicator', 'export class PizzIntIndicator { getElement(){ return document.createElement("div"); } update(){} }'],
    ['@/components/LlmStatusIndicator', 'export class LlmStatusIndicator { getElement(){ return document.createElement("div"); } update(){} }'],
    ['@/components/CustomWidgetPanel', 'export class CustomWidgetPanel { constructor(spec){ this.spec = spec; } getElement(){ return document.createElement("div"); } }'],
    ['@/components/WidgetChatModal', 'export function openWidgetChatModal(){}'],
    ['@/components/McpDataPanel', 'export class McpDataPanel { constructor(spec){ this.spec = spec; } getElement(){ return document.createElement("div"); } }'],
    ['@/components/McpConnectModal', 'export function openMcpConnectModal(){}'],
    ['@/components/DownloadBanner', 'export function detectPlatform(){ return "web"; } export const allButtons = []; export function buttonsForPlatform(){ return []; }'],
    ['@/components/UnifiedSettings', 'export class UnifiedSettings { refreshPanelToggles(){} open(){} }'],
    // The search button prefetches this chunk on hover; the real module pulls in page CSS.
    ['@/app/search-manager', 'export class SearchManager {}'],
    ['@/components/AuthLauncher', 'export class AuthLauncher { open(){} close(){} destroy(){} }'],
    ['@/components/AuthHeaderWidget', 'export class AuthHeaderWidget { constructor(){} getElement(){ return document.createElement("div"); } }'],
  ]);
  const plugin = {
    name: 'mission-event-handler-stubs',
    setup(buildApi: import('esbuild').PluginBuild) {
      buildApi.onResolve({ filter: /.*/ }, (args) => {
        const target = stubs.get(args.path);
        return target ? { path: args.path, namespace: 'mission-stub' } : null;
      });
      buildApi.onLoad({ filter: /.*/, namespace: 'mission-stub' }, (args) => ({
        contents: stubs.get(args.path) ?? '',
        loader: 'js' as const,
        // A stub may re-export a real source file; without a resolve
        // directory esbuild refuses to look on disk even for absolute paths.
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      }));
      buildApi.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'css' as const }));
    },
  };

  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/app/event-handlers.ts', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    plugins: [plugin],
    define: {
      'import.meta.env.VITE_VARIANT': '"full"',
      'import.meta.env.DEV': 'false',
    },
  });
  writeFileSync(outfile, result.outputFiles[0].text, 'utf8');
  cleanupEventHandlerBundle = () => rmSync(tempDir, { recursive: true, force: true });
  const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  return mod.EventHandlerManager as EventHandlerManagerCtor;
}

function makePanelSettings(variant: string): Record<string, PanelConfig> {
  const settings: Record<string, PanelConfig> = {};
  for (const key of Object.keys(ALL_PANELS)) {
    settings[key] = {
      ...getEffectivePanelConfig(key, variant),
      enabled: false,
    };
  }
  settings['runtime-config'] = { name: 'Desktop Configuration', enabled: true, priority: 2 };
  settings['cw-market-note'] = { name: 'Market Note', enabled: true, priority: 3 };
  settings['mcp-risk-feed'] = { name: 'Risk Feed', enabled: false, priority: 3 };
  return settings;
}

function enabledPanelKeys(settings: Record<string, PanelConfig>): string[] {
  return Object.entries(settings)
    .filter(([, config]) => config.enabled)
    .map(([key]) => key)
    .sort();
}

function enabledWorkspacePanelKeys(settings: Record<string, PanelConfig>): string[] {
  return enabledPanelKeys(settings).filter(
    (key) => key !== 'map' && key !== 'runtime-config' && !key.startsWith('cw-') && !key.startsWith('mcp-'),
  );
}

function defaultWorkspacePanelKeys(variant: string): string[] {
  const reset = resetMissionPresetState(makePanelSettings(variant), DEFAULT_MAP_LAYERS, variant);
  return enabledWorkspacePanelKeys(reset.panelSettings);
}

before(async () => {
  EventHandlerManager = await loadEventHandlerManager();
});

after(() => {
  cleanupEventHandlerBundle?.();
});

function resetMissionGlobals(): void {
  delete (globalThis as { __missionAnalytics?: unknown }).__missionAnalytics;
  delete (globalThis as { __missionAis?: unknown }).__missionAis;
  delete (globalThis as { __missionAisConfigured?: unknown }).__missionAisConfigured;
  delete (globalThis as { __missionFreshness?: unknown }).__missionFreshness;
  delete (globalThis as { __missionToastMessages?: unknown }).__missionToastMessages;
  delete (globalThis as { __missionToastCalls?: unknown }).__missionToastCalls;
  delete (globalThis as { __missionAfterPaintTasks?: unknown }).__missionAfterPaintTasks;
  delete (globalThis as { __missionIsProUser?: unknown }).__missionIsProUser;
  delete (globalThis as { __missionIsProTierResolved?: unknown }).__missionIsProTierResolved;
  delete (globalThis as { __missionHasPremium?: unknown }).__missionHasPremium;
  delete (globalThis as { __missionPopoverCalls?: unknown }).__missionPopoverCalls;
}

function setMissionAccess(options: { premium?: boolean; tierResolved?: boolean } = {}): void {
  const access = globalThis as {
    __missionIsProUser?: boolean;
    __missionIsProTierResolved?: boolean;
    __missionHasPremium?: boolean;
  };
  access.__missionIsProUser = options.premium ?? true;
  access.__missionIsProTierResolved = options.tierResolved ?? true;
  access.__missionHasPremium = options.premium ?? true;
}

beforeEach(() => {
  originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  originalHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  originalRequestAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  originalCancelAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  defineLocalStorage(new MemoryStorage());
  defineBrowserGlobals();
  resetMissionGlobals();
  setMissionAccess();
});

afterEach(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else delete (globalThis as { window?: unknown }).window;
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete (globalThis as { document?: unknown }).document;
  if (originalHistory) Object.defineProperty(globalThis, 'history', originalHistory);
  else delete (globalThis as { history?: unknown }).history;
  if (originalRequestAnimationFrame) Object.defineProperty(globalThis, 'requestAnimationFrame', originalRequestAnimationFrame);
  else delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  if (originalCancelAnimationFrame) Object.defineProperty(globalThis, 'cancelAnimationFrame', originalCancelAnimationFrame);
  else delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  resetMissionGlobals();
});

describe('mission preset definitions', () => {
  it('defines the v1 role presets with stable ids', () => {
    assert.deepEqual(
      MISSION_PRESETS.map((preset) => preset.id),
      [
        'crisis-desk',
        'supply-chain-risk',
        'energy-security',
        'osint-newsroom',
        'macro-market-watch',
        'tech-ai-watch',
        'good-news-explorer',
        'nq-day-trader',
        'country-watcher',
        'protective-travel',
      ],
    );
  });

  it('uses consistent plain-language labels for broad audience personas', () => {
    assert.equal(getMissionPreset('osint-newsroom')?.label, 'Breaking World News');
    assert.equal(getMissionPreset('osint-newsroom')?.shortLabel, 'Breaking World News');
    assert.equal(getMissionPreset('macro-market-watch')?.label, 'Markets & Macro');
    assert.equal(getMissionPreset('macro-market-watch')?.shortLabel, 'Markets & Macro');
    assert.equal(getMissionPreset('crisis-desk')?.label, 'Crisis & Security');
    assert.equal(getMissionPreset('crisis-desk')?.shortLabel, 'Crisis & Security');
    assert.equal(getMissionPreset('country-watcher')?.label, 'Track a Country');
    assert.equal(getMissionPreset('country-watcher')?.shortLabel, 'Track a Country');
    assert.equal(getMissionPreset('tech-ai-watch')?.label, 'Tech / AI Watcher');
    assert.equal(getMissionPreset('tech-ai-watch')?.shortLabel, 'Tech');
    assert.equal(getMissionPreset('good-news-explorer')?.label, 'Good News Explorer');
    assert.equal(getMissionPreset('good-news-explorer')?.shortLabel, 'Good');
  });

  it('uses known panel and layer keys without duplicate ids', () => {
    const ids = new Set<string>();
    for (const preset of MISSION_PRESETS) {
      assert.equal(ids.has(preset.id), false, `${preset.id} is duplicated`);
      ids.add(preset.id);
      assert.ok(preset.label.length > 0, `${preset.id} needs a label`);
      assert.ok(preset.description.length > 0, `${preset.id} needs a description`);
      assert.ok(preset.panels.includes('map'), `${preset.id} must include the map panel`);
      assert.ok(preset.panels.length > 3, `${preset.id} should enable a useful panel set`);
      assert.ok(preset.layers.length > 0, `${preset.id} should enable map layers`);
      assert.equal(new Set(preset.panels).size, preset.panels.length, `${preset.id} repeats panel ids`);
      assert.equal(new Set(preset.layers).size, preset.layers.length, `${preset.id} repeats layer ids`);

      for (const panelId of preset.panels) {
        assert.ok(ALL_PANELS[panelId], `${preset.id} references unknown panel ${panelId}`);
      }
      for (const layerId of preset.layers) {
        assert.ok(LAYER_REGISTRY[layerId], `${preset.id} references unknown layer ${String(layerId)}`);
      }
    }
  });

  it('returns null for unknown preset ids', () => {
    assert.equal(getMissionPreset('missing'), null);
    assert.equal(getMissionPreset(null), null);
  });
});

describe('first-visit mission prompt eligibility and intent grouping (#11542)', () => {
  it('allows clean URLs and non-deep-link tracking/locale query params', () => {
    for (const search of [
      '',
      '?',
      '?utm_source=email&utm_medium=broadcast&utm_campaign=launch',
      '?UTM_SOURCE=chatgpt.com&ref=home',
      '?wm_referral=partner_code&utm_source=email',
      '?lang=es',
      '?fbclid=IwAR0abc&gclid=Cj0KCQ',
      '?utm_source=twitter&lang=fr&ref=bio&msclkid=123',
    ]) {
      assert.equal(isMissionPromptUrlEligible(search), true, `expected eligible: ${search}`);
    }
  });

  it('skips auto-prompt when any explicit deep-link query param, pathname, or share hash is present', () => {
    for (const search of [
      '?c=UA',
      '?country=UA',
      '?chokepoint=hormuz',
      '?settings=notifications',
      '?q=taiwan',
      '?lat=35.6&lon=51.3',
      '?embed=1',
      '?wm_checkout=success',
      '?billing=portal&utm_source=email',
      '?checkoutProduct=pro',
      '?view=mena&zoom=4',
      '?layers=conflicts',
      '?utm_source=newsletter&c=US',
      '?lang=en&q=iran',
    ]) {
      assert.equal(isMissionPromptUrlEligible(search), false, `expected ineligible: ${search}`);
    }
    assert.equal(
      isMissionPromptUrlEligible('?utm_source=newsletter', { pathname: '/stocks/AAPL' }),
      false,
      'stock research pathname must suppress auto-open',
    );
    assert.equal(
      isMissionPromptUrlEligible('', { hash: '#orbital=35.6,51.3;25544-12345' }),
      false,
      'orbital share hash must suppress auto-open',
    );
  });

  it('leads with plain-language first-visit intents and hides focus-locked presets when unentitled', () => {
    const freeGroups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: false });
    assert.deepEqual(
      freeGroups.primary.map((item) => [item.preset.id, item.displayLabel]),
      [
        ['osint-newsroom', 'Breaking World News'],
        ['macro-market-watch', 'Markets & Macro'],
        ['crisis-desk', 'Crisis & Security'],
        ['country-watcher', 'Track a Country'],
      ],
    );
    assert.equal(
      [...freeGroups.primary, ...freeGroups.secondary].some((item) => item.preset.id === 'protective-travel'),
      false,
      'free/signed-out first-timers must not see Pro-locked protective-travel',
    );
    assert.deepEqual(
      freeGroups.secondary.map((item) => item.preset.id),
      ['supply-chain-risk', 'energy-security', 'tech-ai-watch', 'good-news-explorer'],
    );

    const focusGroups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: true });
    assert.equal(
      focusGroups.secondary.some((item) => item.preset.id === 'protective-travel'),
      true,
      'focus-entitled users keep protective-travel in More views',
    );
  });

  it('provides curated quick-jump countries and sorted full country options', () => {
    const { featured, all } = getMissionCountryJumpOptions();
    assert.ok(featured.length >= 5 && featured.length <= 8, 'featured quick-jump countries should stay compact');
    assert.ok(featured.some((c) => c.code === 'US'));
    assert.ok(featured.some((c) => c.code === 'UA'));
    assert.ok(all.length >= 25, 'all jump options should include the curated country catalog');
    const names = all.map((c) => c.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
  });
});

describe('applyMissionPresetToState', () => {
  it('applies a coherent full-variant preset while preserving dynamic panels', () => {
    const current = makePanelSettings('full');
    const applied = applyMissionPresetToState('crisis-desk', current, DEFAULT_MAP_LAYERS, 'full');

    assert.equal(applied.preset.id, 'crisis-desk');
    assert.equal(applied.panelSettings.map?.enabled, true);
    assert.equal(applied.panelSettings['live-news']?.enabled, true);
    assert.equal(applied.panelSettings['strategic-risk']?.enabled, true);
    assert.equal(applied.panelSettings.markets?.enabled, false);
    assert.equal(applied.panelSettings['cw-market-note']?.enabled, true);
    assert.equal(applied.panelSettings['mcp-risk-feed']?.enabled, false);
    assert.deepEqual(applied.panelOrder.slice(0, 5), [
      'live-news',
      'insights',
      'strategic-posture',
      'cii',
      'strategic-risk',
    ]);
    assert.equal(applied.mapLayers.conflicts, true);
    assert.equal(applied.mapLayers.ciiChoropleth, true);
  });

  it('lists NQ Day Trader only on finance and rejects it on other variants', () => {
    const financeIds = getMissionPresetsForVariant('finance').map((preset) => preset.id);
    assert.equal(financeIds.length, 9);
    assert.ok(financeIds.includes('nq-day-trader'));
    for (const variant of VARIANTS.filter((item) => item !== 'finance')) {
      const ids = getMissionPresetsForVariant(variant).map((preset) => preset.id);
      // Protective Travel is offered on the full variant only (#10453).
      const expected = variant === 'full' ? 9 : 8;
      assert.equal(ids.length, expected, `${variant} should keep the eight shared missions${variant === 'full' ? ' plus Protective Travel' : ''}`);
      assert.ok(!ids.includes('nq-day-trader'), `${variant} must not offer NQ Day Trader`);
    }

    const before = makePanelSettings('full');
    const snapshot = structuredClone(before);
    assert.throws(
      () => applyMissionPresetToState('nq-day-trader', before, DEFAULT_MAP_LAYERS, 'full'),
      /not available on this variant/,
    );
    assert.deepEqual(before, snapshot);
  });

  it('applies the NQ Day Trader workspace without touching the market watchlist', () => {
    const originalWatchlist = '["AAPL","MSFT","NVDA"]';
    localStorage.setItem(MARKET_WATCHLIST_STORAGE_KEY, originalWatchlist);

    const current = makePanelSettings('finance');
    const applied = applyMissionPresetToState('nq-day-trader', current, DEFAULT_MAP_LAYERS, 'finance');

    assert.equal(applied.preset.id, 'nq-day-trader');
    assert.equal(applied.preset.view, 'america');
    assert.equal(applied.preset.timeRange, '24h');
    assert.deepEqual(applied.panelOrder, [
      'nq-pulse',
      'nq-catalysts',
      'nq-news',
      'live-news',
      'heatmap',
      'economic',
      'fear-greed',
      'fsi',
      'yield-curve',
      'markets',
    ]);
    for (const key of applied.panelOrder) {
      assert.equal(applied.panelSettings[key]?.enabled, true, `${key} should be enabled`);
    }
    assert.equal(applied.mapLayers.stockExchanges, true);
    assert.equal(applied.mapLayers.financialCenters, true);
    assert.equal(applied.mapLayers.centralBanks, true);
    assert.equal(applied.mapLayers.economic, true);
    assert.equal(applied.mapLayers.outages, true);
    assert.equal(applied.mapLayers.conflicts, false);
    assert.equal(localStorage.getItem(MARKET_WATCHLIST_STORAGE_KEY), originalWatchlist);

    const reset = resetMissionPresetState(applied.panelSettings, DEFAULT_MAP_LAYERS, 'finance');
    assert.equal(reset.panelSettings['nq-pulse']?.enabled, false);
    assert.equal(reset.panelSettings['nq-catalysts']?.enabled, false);
    assert.equal(reset.panelSettings['nq-news']?.enabled, false);
    assert.equal(localStorage.getItem(MARKET_WATCHLIST_STORAGE_KEY), originalWatchlist);
  });

  it('filters enabled panels to the active variant instead of creating mini-variants', () => {
    for (const variant of VARIANTS) {
      const allowedPanels = new Set(VARIANT_DEFAULTS[variant] ?? []);
      for (const preset of MISSION_PRESETS) {
        if (!isMissionPresetAvailableForVariant(preset, variant)) continue;
        const applied = applyMissionPresetToState(
          preset.id,
          makePanelSettings(variant),
          DEFAULT_MAP_LAYERS,
          variant,
        );
        for (const panelId of enabledPanelKeys(applied.panelSettings)) {
          if (panelId === 'map' || panelId === 'runtime-config' || panelId.startsWith('cw-') || panelId.startsWith('mcp-')) {
            continue;
          }
          assert.ok(
            allowedPanels.has(panelId),
            `${preset.id} enabled ${panelId} outside ${variant} variant defaults`,
          );
        }
      }
    }
  });

  it('falls back to variant defaults when a preset has too few matching panels', () => {
    for (const preset of MISSION_PRESETS.filter((preset) => (
      preset.id !== 'good-news-explorer'
      && preset.id !== 'country-watcher'
      && isMissionPresetAvailableForVariant(preset, 'happy')
    ))) {
      const applied = applyMissionPresetToState(
        preset.id,
        makePanelSettings('happy'),
        DEFAULT_MAP_LAYERS,
        'happy',
      );
      assert.deepEqual(
        enabledWorkspacePanelKeys(applied.panelSettings),
        defaultWorkspacePanelKeys('happy'),
        `happy/${preset.id} should fall back to happy defaults`,
      );
    }

    const happyApplied = applyMissionPresetToState(
      'good-news-explorer',
      makePanelSettings('happy'),
      DEFAULT_MAP_LAYERS,
      'happy',
    );
    assert.deepEqual(happyApplied.panelOrder.slice(0, 4), [
      'positive-feed',
      'progress',
      'counters',
      'spotlight',
    ]);
    assert.equal(happyApplied.mapLayers.positiveEvents, true);
    assert.equal(happyApplied.mapLayers.speciesRecovery, true);

    const happyCountryWatcher = applyMissionPresetToState(
      'country-watcher',
      makePanelSettings('happy'),
      DEFAULT_MAP_LAYERS,
      'happy',
    );
    assert.deepEqual(happyCountryWatcher.panelOrder, [
      'positive-feed',
      'progress',
      'spotlight',
      'species',
      'renewable',
    ]);
    assert.notDeepEqual(
      enabledWorkspacePanelKeys(happyCountryWatcher.panelSettings),
      defaultWorkspacePanelKeys('happy'),
    );
    assert.equal(happyCountryWatcher.mapLayers.happiness, true);

    const techApplied = applyMissionPresetToState(
      'tech-ai-watch',
      makePanelSettings('tech'),
      DEFAULT_MAP_LAYERS,
      'tech',
    );
    assert.deepEqual(techApplied.panelOrder.slice(0, 5), [
      'live-news',
      'insights',
      'ai',
      'tech',
      'startups',
    ]);
    assert.equal(techApplied.mapLayers.datacenters, true);
    assert.equal(techApplied.mapLayers.startupHubs, true);

    for (const [variant, presetId] of [
      ['tech', 'energy-security'],
      ['commodity', 'osint-newsroom'],
      ['energy', 'osint-newsroom'],
    ] as const) {
      const applied = applyMissionPresetToState(
        presetId,
        makePanelSettings(variant),
        DEFAULT_MAP_LAYERS,
        variant,
      );
      assert.deepEqual(
        enabledWorkspacePanelKeys(applied.panelSettings),
        defaultWorkspacePanelKeys(variant),
        `${variant}/${presetId} should fall back to ${variant} defaults`,
      );
    }
  });

  it('never applies a preset as an empty or single-panel workspace across variants', () => {
    for (const variant of VARIANTS) {
      for (const preset of MISSION_PRESETS) {
        if (!isMissionPresetAvailableForVariant(preset, variant)) continue;
        const applied = applyMissionPresetToState(
          preset.id,
          makePanelSettings(variant),
          DEFAULT_MAP_LAYERS,
          variant,
        );
        assert.ok(
          enabledWorkspacePanelKeys(applied.panelSettings).length >= 2,
          `${variant}/${preset.id} should keep a useful workspace`,
        );
      }
    }
  });

  it('sanitizes preset layers through each variant allowlist', () => {
    for (const variant of VARIANTS) {
      const allowedLayers = getAllowedLayerKeys(variant);
      for (const preset of MISSION_PRESETS) {
        if (!isMissionPresetAvailableForVariant(preset, variant)) continue;
        const applied = applyMissionPresetToState(
          preset.id,
          makePanelSettings(variant),
          DEFAULT_MAP_LAYERS,
          variant,
        );
        for (const [layerId, enabled] of Object.entries(applied.mapLayers)) {
          if (!enabled) continue;
          assert.ok(
            allowedLayers.has(layerId as keyof typeof LAYER_REGISTRY),
            `${preset.id} enabled layer ${layerId} outside ${variant} allowlist`,
          );
        }
      }
    }
  });
});

describe('resetMissionPresetState', () => {
  it('restores active variant defaults and preserves dynamic panels', () => {
    const current = makePanelSettings('full');
    current['live-news']!.enabled = false;
    current.markets!.enabled = true;
    current['cw-market-note']!.enabled = true;

    const reset = resetMissionPresetState(current, DEFAULT_MAP_LAYERS, 'full');

    assert.deepEqual(reset.panelOrder, VARIANT_DEFAULTS.full.filter((key) => key !== 'map'));
    assert.equal(reset.panelSettings.map?.enabled, true);
    assert.equal(reset.panelSettings['live-news']?.enabled, getEffectivePanelConfig('live-news', 'full').enabled);
    assert.equal(reset.panelSettings['energy-risk-overview']?.enabled, false);
    assert.equal(reset.panelSettings['cw-market-note']?.enabled, true);
    assert.deepEqual(reset.mapLayers, DEFAULT_MAP_LAYERS);
  });
});

describe('mission preset renderer filtering', () => {
  it('removes DeckGL-only energy layers on the mobile/SVG fallback path', () => {
    const applied = applyMissionPresetToState(
      'energy-security',
      makePanelSettings('energy'),
      DEFAULT_MAP_LAYERS,
      'energy',
    );

    assert.equal(applied.mapLayers.storageFacilities, true);
    assert.equal(applied.mapLayers.fuelShortages, true);
    assert.equal(applied.mapLayers.liveTankers, true);

    const filtered = filterMissionLayersForRenderer(applied.mapLayers, 'svg', DEFAULT_MAP_LAYERS);

    assert.equal(filtered.storageFacilities, false);
    assert.equal(filtered.fuelShortages, false);
    assert.equal(filtered.liveTankers, false);
    assert.ok(Object.values(filtered).some(Boolean), 'renderer filtering should keep executable context layers');
  });

  it('also filters fallback layers when every preset layer is renderer-incompatible', () => {
    const presetLayers = { ...DEFAULT_MAP_LAYERS };
    for (const key of Object.keys(presetLayers) as Array<keyof typeof presetLayers>) {
      presetLayers[key] = false;
    }
    presetLayers.storageFacilities = true;

    const fallbackLayers = { ...DEFAULT_MAP_LAYERS, storageFacilities: true };
    const filtered = filterMissionLayersForRenderer(presetLayers, 'svg', fallbackLayers);

    assert.equal(filtered.storageFacilities, false);
    assert.ok(Object.values(filtered).some(Boolean), 'filtered fallback should keep executable default layers');
  });

  it('removes supply-chain resilienceScore on the mobile/SVG fallback path', () => {
    const applied = applyMissionPresetToState(
      'supply-chain-risk',
      makePanelSettings('full'),
      DEFAULT_MAP_LAYERS,
      'full',
    );

    assert.equal(applied.mapLayers.resilienceScore, true);

    const filtered = filterMissionLayersForRenderer(applied.mapLayers, 'svg', DEFAULT_MAP_LAYERS);

    assert.equal(filtered.resilienceScore, false);
    assert.equal(filtered.tradeRoutes, true);
    assert.ok(Object.values(filtered).some(Boolean), 'renderer filtering should keep executable supply-chain layers');
  });
});

describe('mission preset persistence', () => {
  it('saves, loads, clears, and dismisses mission state', () => {
    assert.equal(loadStoredMissionPreset(), null);
    assert.equal(isMissionPresetPromptDismissed(), false);

    saveMissionPreset('crisis-desk');

    assert.equal(localStorage.getItem(MISSION_PRESET_STORAGE_KEY), 'crisis-desk');
    assert.equal(localStorage.getItem(MISSION_PRESET_DISMISSED_KEY), '1');
    assert.equal(loadStoredMissionPreset()?.id, 'crisis-desk');
    assert.equal(isMissionPresetPromptDismissed(), true);

    clearMissionPreset();

    assert.equal(loadStoredMissionPreset(), null);
    assert.equal(localStorage.getItem(MISSION_PRESET_STORAGE_KEY), null);
    assert.equal(isMissionPresetPromptDismissed(), true);
  });

  it('treats unknown stored ids as absent', () => {
    localStorage.setItem(MISSION_PRESET_STORAGE_KEY, 'stale');

    assert.equal(loadStoredMissionPreset(), null);
  });

  it('ignores a stored NQ Day Trader preset on a non-finance variant', () => {
    localStorage.setItem(MISSION_PRESET_STORAGE_KEY, 'nq-day-trader');
    assert.equal(loadStoredMissionPreset('full'), null);
    assert.equal(loadStoredMissionPreset('finance')?.id, 'nq-day-trader');
  });

  it('does not throw when storage is unavailable', () => {
    defineLocalStorage({
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
      removeItem() { throw new Error('blocked'); },
    });

    assert.doesNotThrow(() => saveMissionPreset('crisis-desk'));
    assert.equal(loadStoredMissionPreset()?.id, 'crisis-desk');
    assert.doesNotThrow(() => clearMissionPreset());
    assert.doesNotThrow(() => dismissMissionPresetPrompt());
    assert.equal(loadStoredMissionPreset(), null);
    assert.equal(isMissionPresetPromptDismissed(), true);
  });

  it('publishes same-tab mission changes and isolates listener failures', () => {
    const seen: Array<string | null> = [];
    const stopThrowing = onMissionPresetChange(() => { throw new Error('consumer failed'); });
    const stop = onMissionPresetChange((preset) => seen.push(preset?.id ?? null));

    saveMissionPreset('crisis-desk');
    clearMissionPreset();

    assert.deepEqual(seen, ['crisis-desk', null]);
    stopThrowing();
    stop();
    saveMissionPreset('country-watcher');
    assert.deepEqual(seen, ['crisis-desk', null]);
  });
});

type MissionTestCallbacks = {
  appliedOrders: string[][];
  appliedOrderArgs: Array<string[] | undefined>;
  appliedBottomArgs: Array<readonly string[] | undefined>;
  loadDataForLayer: string[];
  stopLayerActivity: string[];
  loadAllDataCalls: number;
  syncDataFreshnessCalls: number;
  mountLiveNewsCalls: number;
  waitForAisCalls: number;
  applyPanelSettingsCalls: number;
  focusPrompts: number;
  focusPromptCompletions: Array<(() => void) | undefined>;
  focusGates: number;
  setActiveTabId: (tabId: string | null) => void;
};

type MissionHarness = {
  ctx: {
    panelSettings: Record<string, PanelConfig>;
    mapLayers: MapLayers;
    map: ReturnType<typeof makeMapSpy>;
    unifiedSettings: { refreshes: number; refreshPanelToggles(): void };
  };
  callbacks: MissionTestCallbacks;
  manager: EventHandlerManagerCtor extends new (...args: unknown[]) => infer Instance ? Instance & Record<string, (arg?: unknown) => void> : never;
  storage: MemoryStorage;
};

function activeLayers(layers: MapLayers): string[] {
  return Object.entries(layers)
    .filter(([, enabled]) => enabled)
    .map(([key]) => key)
    .sort();
}

function readJsonStorage<T>(key: string): T {
  const raw = localStorage.getItem(key);
  assert.ok(raw, `${key} should be persisted`);
  return JSON.parse(raw) as T;
}

function latestUrl(): URL {
  const history = globalThis.history as unknown as { latestUrl: string };
  assert.ok(history.latestUrl, 'URL state should have been synced');
  return new URL(history.latestUrl);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForMissionTimers(): Promise<void> {
  await wait(320);
}

function makeMapSpy(options: {
  isGlobe?: boolean;
  isDeckGLActive?: boolean;
  center?: { lat: number; lon: number };
} = {}) {
  const state = {
    view: 'global',
    zoom: 2.3,
    timeRange: '7d',
    layers: { ...DEFAULT_MAP_LAYERS },
    center: options.center ?? { lat: 0, lon: 0 },
  };
  const calls = {
    setLayers: [] as MapLayers[],
    setView: [] as Array<{ view: string; zoom?: number }>,
    setCenter: [] as Array<{ lat: number; lon: number; zoom?: number }>,
    setTimeRange: [] as string[],
    setLayerLoading: [] as Array<{ layer: string; loading: boolean }>,
  };
  return {
    calls,
    setLayers(layers: MapLayers) {
      calls.setLayers.push({ ...layers });
      state.layers = { ...layers };
    },
    setView(view: string, zoom?: number) {
      calls.setView.push({ view, zoom });
      state.view = view;
      state.zoom = zoom ?? (view === 'global' ? 2.3 : state.zoom);
      state.center = { lat: 20, lon: 0 };
    },
    setCenter(lat: number, lon: number, zoom?: number) {
      calls.setCenter.push({ lat, lon, zoom });
      state.center = { lat, lon };
      if (zoom !== undefined) state.zoom = zoom;
    },
    setTimeRange(timeRange: string) {
      calls.setTimeRange.push(timeRange);
      state.timeRange = timeRange;
    },
    getState() {
      return { ...state };
    },
    getCenter() {
      return { ...state.center };
    },
    isGlobeMode() {
      return options.isGlobe ?? false;
    },
    isDeckGLActive() {
      return options.isDeckGLActive ?? true;
    },
    setLayerLoading(layer: string, loading: boolean) {
      calls.setLayerLoading.push({ layer, loading });
    },
  };
}

function createMissionHarness(options: {
  mobile?: boolean;
  storage?: MemoryStorage;
  map?: ReturnType<typeof makeMapSpy>;
  freeTierFallback?: boolean;
  /** The account may set a focus (Pro Business, API Business, Enterprise). */
  focusAllowed?: boolean;
  /** Initial active tab id for tab-scoped Undo checks. */
  activeTabId?: string | null;
  initialMissionPromptUrlEligible?: boolean;
  onApplyPanels?: (settings: Record<string, PanelConfig>) => void;
} = {}): MissionHarness {
  const storage = options.storage ?? new MemoryStorage();
  defineLocalStorage(storage);
  const document = defineBrowserGlobals();
  const mount = document.createElement('span');
  mount.id = 'missionPresetMount';
  document.body.appendChild(mount);

  let currentTabId: string | null = options.activeTabId ?? 'tab-1';
  const callbacks: MissionTestCallbacks = {
    appliedOrders: [],
    appliedOrderArgs: [],
    appliedBottomArgs: [],
    loadDataForLayer: [],
    stopLayerActivity: [],
    loadAllDataCalls: 0,
    syncDataFreshnessCalls: 0,
    mountLiveNewsCalls: 0,
    waitForAisCalls: 0,
    applyPanelSettingsCalls: 0,
    focusPrompts: 0,
    focusPromptCompletions: [],
    focusGates: 0,
    setActiveTabId: (tabId: string | null) => {
      currentTabId = tabId;
    },
  };
  const unifiedSettings = {
    refreshes: 0,
    refreshPanelToggles() {
      this.refreshes += 1;
    },
  };
  const ctx = {
    map: options.map ?? makeMapSpy(),
    isMobile: options.mobile ?? false,
    isDesktopApp: false,
    container: document.body,
    panels: {},
    newsPanels: {},
    panelSettings: makePanelSettings('full'),
    mapLayers: { ...DEFAULT_MAP_LAYERS },
    allNews: [],
    newsByCategory: {},
    latestMarkets: [],
    latestPredictions: [],
    latestClusters: [],
    intelligenceCache: {},
    cyberThreatsCache: null,
    disabledSources: new Set<string>(),
    currentTimeRange: '7d',
    inFlight: new Set<string>(),
    seenGeoAlerts: new Set<string>(),
    monitors: [],
    signalModal: null,
    statusPanel: null,
    searchModal: null,
    findingsBadge: null,
    breakingBanner: null,
    playbackControl: null,
    exportPanel: null,
    unifiedSettings,
    pizzintIndicator: null,
    correlationEngine: null,
    llmStatusIndicator: null,
    countryBriefPage: null,
    countryTimeline: null,
    positivePanel: null,
    countersPanel: null,
    progressPanel: null,
    breakthroughsPanel: null,
    heroPanel: null,
    digestPanel: null,
    speciesPanel: null,
    renewablePanel: null,
    authModal: null,
    authHeaderWidget: null,
    tvMode: null,
    happyAllItems: [],
    isDestroyed: false,
    isPlaybackMode: false,
    isIdle: false,
    initialLoadComplete: true,
    resolvedLocation: 'global',
    activeChokepoint: null,
    pendingCountryBrief: null,
    initialUrlState: null,
    initialMissionPromptUrlEligible: options.initialMissionPromptUrlEligible,
    PANEL_ORDER_KEY: 'panel-order',
    PANEL_SPANS_KEY: 'worldmonitor-panel-spans',
  };

  const manager = new EventHandlerManager(ctx, {
    updateSearchIndex() {},
    loadAllData: async () => { callbacks.loadAllDataCalls += 1; },
    flushStaleRefreshes() {},
    setHiddenSince() {},
    loadDataForLayer: (layer: string) => callbacks.loadDataForLayer.push(layer),
    waitForAisData: () => { callbacks.waitForAisCalls += 1; },
    syncDataFreshnessWithLayers: () => { callbacks.syncDataFreshnessCalls += 1; },
    applyPanelSettings: () => {
      callbacks.applyPanelSettingsCalls += 1;
      options.onApplyPanels?.(ctx.panelSettings);
    },
    applySavedPanelOrder: (panelOrder?: string[], bottomSet?: readonly string[]) => {
      callbacks.appliedOrderArgs.push(panelOrder);
      callbacks.appliedBottomArgs.push(bottomSet);
      callbacks.appliedOrders.push([...(panelOrder ?? [])]);
    },
    stopLayerActivity: (layer: keyof MapLayers) => callbacks.stopLayerActivity.push(String(layer)),
    mountLiveNewsIfReady: () => { callbacks.mountLiveNewsCalls += 1; },
    isFreeTierFallbackActive: () => options.freeTierFallback === true,
    getActiveTabId: () => currentTabId,
    canUseFocus: () => options.focusAllowed === true,
    promptForFocus: (onComplete?: () => void) => {
      callbacks.focusPrompts += 1;
      callbacks.focusPromptCompletions.push(onComplete);
    },
    showFocusGate: () => { callbacks.focusGates += 1; },
  });

  return { ctx, callbacks, manager: manager as MissionHarness['manager'], storage };
}

describe('mission preset shell integration', () => {
  it('rechecks mission prompt eligibility before the idle auto-open fires', async () => {
    const { manager } = createMissionHarness();
    const opened: Array<{ anchor: unknown; mobile: unknown }> = [];

    manager.setupMissionPresets();
    manager.openMissionPresetPopover = (anchor: unknown, mobile: unknown) => {
      opened.push({ anchor, mobile });
    };

    const tasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    assert.equal(tasks.length, 1, 'desktop startup should schedule one mission prompt idle task');

    saveMissionPreset('supply-chain-risk');
    tasks[0]!();

    assert.deepEqual(opened, [], 'stored mission state should cancel the delayed auto-open');
  });

  it('auto-opens on mobile and UTM/lang arrivals while skipping deep links and customized layouts (#11542)', () => {
    // 1. Mobile + UTM arrival schedules auto-open with mobile=true, trigger='auto'
    const mobileHarness = createMissionHarness({ mobile: true });
    (window.location as { search: string }).search = '?utm_source=email&lang=es&ref=newsletter';
    const mobileOpened: Array<{ anchor: unknown; mobile: unknown; trigger: unknown }> = [];
    mobileHarness.manager.openMissionPresetPopover = (anchor: unknown, mobile: unknown, trigger: unknown) => {
      mobileOpened.push({ anchor, mobile, trigger });
    };
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    mobileHarness.manager.setupMissionPresets();
    const mobileTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    assert.equal(mobileTasks.length, 1, 'mobile UTM first visit should schedule the mission prompt');
    mobileTasks[0]!();
    assert.deepEqual(mobileOpened, [{ anchor: null, mobile: true, trigger: 'auto' }]);

    // 2. Deep-link arrival skips the mission prompt even when combined with UTM params
    const deepLinkHarness = createMissionHarness();
    (window.location as { search: string }).search = '?utm_source=email&c=UA';
    const deepLinkOpened: unknown[] = [];
    deepLinkHarness.manager.openMissionPresetPopover = (...args: unknown[]) => deepLinkOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    deepLinkHarness.manager.setupMissionPresets();
    const deepLinkTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    for (const run of deepLinkTasks) run();
    assert.deepEqual(deepLinkOpened, [], 'deep-link query param must suppress auto-open');

    // 3. Existing customized layout (panel-spans) skips auto-open (schedules About-you handoff instead)
    const customHarness = createMissionHarness();
    localStorage.setItem('worldmonitor-panel-spans', JSON.stringify({ 'live-news': 2 }));
    const customOpened: unknown[] = [];
    customHarness.manager.openMissionPresetPopover = (...args: unknown[]) => customOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    customHarness.manager.setupMissionPresets();
    const customTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    for (const run of customTasks) run();
    assert.deepEqual(customOpened, [], 'existing custom layout must suppress auto-open');

    // 4. Pre-stripped arrival URL snapshot suppresses auto-open even after window.location.search is cleared
    const preStrippedHarness = createMissionHarness({ initialMissionPromptUrlEligible: false });
    (window.location as { search: string }).search = '';
    const preStrippedOpened: unknown[] = [];
    preStrippedHarness.manager.openMissionPresetPopover = (...args: unknown[]) => preStrippedOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    preStrippedHarness.manager.setupMissionPresets();
    const preStrippedTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    for (const run of preStrippedTasks) run();
    assert.deepEqual(preStrippedOpened, [], 'pre-stripped ineligible arrival URL must suppress auto-open');

    // 5. Saved map-side or Settings panel visibility changes suppress auto-open,
    //    whereas free-tier proGated clamps alone do not count as user customization.
    const mapSideHarness = createMissionHarness({ mobile: true });
    localStorage.setItem('map-side', 'right');
    const mapSideOpened: unknown[] = [];
    mapSideHarness.manager.openMissionPresetPopover = (...args: unknown[]) => mapSideOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    mapSideHarness.manager.setupMissionPresets();
    for (const run of (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? []) run();
    assert.deepEqual(mapSideOpened, [], 'saved map-side preference must suppress auto-open');

    const panelToggleHarness = createMissionHarness({ mobile: true });
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ 'live-news': { name: 'Live News', enabled: false, priority: 1 } }));
    const panelToggleOpened: unknown[] = [];
    panelToggleHarness.manager.openMissionPresetPopover = (...args: unknown[]) => panelToggleOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    panelToggleHarness.manager.setupMissionPresets();
    for (const run of (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? []) run();
    assert.deepEqual(panelToggleOpened, [], 'explicitly toggled panel visibility must suppress auto-open');

    const proGatedHarness = createMissionHarness({ mobile: true });
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ 'live-news': { name: 'Live News', enabled: false, priority: 1, proGated: true } }));
    const proGatedOpened: unknown[] = [];
    proGatedHarness.manager.openMissionPresetPopover = (...args: unknown[]) => proGatedOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    proGatedHarness.manager.setupMissionPresets();
    for (const run of (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? []) run();
    assert.equal(proGatedOpened.length, 1, 'free-tier proGated panel clamps must not suppress first-visit auto-open');
  });

  it('does not reopen in the same load after manual open/outside close, preserves pending manual opens, and rechecks exclusions after import (#11542)', async () => {
    const readAnalytics = () =>
      ((globalThis as { __missionAnalytics?: Array<{ name: string; args: unknown[] }> }).__missionAnalytics ?? []);

    // 1. Manual open followed by outside close prevents deferred auto-open in the same load,
    //    without persisting permanent dismissal for future loads.
    resetMissionGlobals();
    const manualFirst = createMissionHarness();
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    manualFirst.manager.setupMissionPresets();
    const idleTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    assert.equal(idleTasks.length, 1);

    await manualFirst.manager.openMissionPresetPopover(null, false, 'manual');
    await wait(10);
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const outsideClick = new Event('click');
    Object.defineProperty(outsideClick, 'target', { value: outside });
    document.dispatchEvent(outsideClick);
    assert.equal(isMissionPresetPromptDismissed(), false, 'outside click must stay non-persistent');

    idleTasks[0]!();
    await wait(10);
    assert.deepEqual(
      readAnalytics().filter((entry) => entry.name === 'trackMissionPickerShown'),
      [{ name: 'trackMissionPickerShown', args: ['manual', 'desktop'] }],
      'deferred auto-open must not reopen after picker was already shown this load',
    );
    manualFirst.manager.closeMissionPresetPopover();

    // 2. Pending manual open is preserved when the deferred idle callback fires mid-load
    resetMissionGlobals();
    const pendingManual = createMissionHarness();
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    pendingManual.manager.setupMissionPresets();
    const pendingIdle = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    const manualPromise = pendingManual.manager.openMissionPresetPopover(null, false, 'manual');
    pendingIdle[0]!(); // fires synchronously while dynamic import is pending
    await manualPromise;
    await wait(10);
    assert.deepEqual(
      readAnalytics().filter((entry) => entry.name === 'trackMissionPickerShown'),
      [{ name: 'trackMissionPickerShown', args: ['manual', 'desktop'] }],
      'idle callback must not preempt an in-flight manual open',
    );
    pendingManual.manager.closeMissionPresetPopover();

    // 3. Intervening overlay opening while auto-open dynamic import resolves cancels auto-open
    resetMissionGlobals();
    const raceHarness = createMissionHarness();
    raceHarness.manager.setupMissionPresets();
    const autoPromise = raceHarness.manager.openMissionPresetPopover(null, false, 'auto');
    const briefPanel = document.createElement('aside');
    briefPanel.id = 'country-deep-dive-panel';
    briefPanel.className = 'country-deep-dive active';
    document.body.appendChild(briefPanel);
    await autoPromise;
    assert.deepEqual(
      readAnalytics().filter((entry) => entry.name === 'trackMissionPickerShown'),
      [],
      'auto-open must cancel after import if an overlay opened while loading',
    );
    raceHarness.manager.closeMissionPresetPopover();
  });

  it('skips delayed auto-open when Country Brief or MapPopup opens before idle fires (#11542)', () => {
    const briefHarness = createMissionHarness();
    const briefOpened: unknown[] = [];
    briefHarness.manager.openMissionPresetPopover = (...args: unknown[]) => briefOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    briefHarness.manager.setupMissionPresets();
    const briefPanel = document.createElement('aside');
    briefPanel.id = 'country-deep-dive-panel';
    briefPanel.className = 'country-deep-dive active';
    document.body.appendChild(briefPanel);
    const briefTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    assert.equal(briefTasks.length, 1);
    briefTasks[0]!();
    assert.deepEqual(briefOpened, [], 'active Country Brief must suppress delayed auto-open');

    const popupHarness = createMissionHarness({ mobile: true });
    const popupOpened: unknown[] = [];
    popupHarness.manager.openMissionPresetPopover = (...args: unknown[]) => popupOpened.push(args);
    (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks = [];
    popupHarness.manager.setupMissionPresets();
    const popup = document.createElement('div');
    popup.className = 'map-popup map-popup-sheet';
    document.body.appendChild(popup);
    const popupTasks = (globalThis as { __missionAfterPaintTasks?: Array<() => void> }).__missionAfterPaintTasks ?? [];
    assert.equal(popupTasks.length, 1);
    popupTasks[0]!();
    assert.deepEqual(popupOpened, [], 'open MapPopup must suppress delayed auto-open');
  });

  it('gates focus-locked presets and wires dismissal telemetry/persistence in openMissionPresetPopover (#11542)', async () => {
    type RecordedPopoverCall = {
      options: {
        groups: { primary: Array<{ preset: { id: string } }>; secondary: Array<{ preset: { id: string } }> };
        onDismiss: (reason: 'close' | 'escape' | 'outside' | 'keep-default') => void;
      };
      handle: { element: MiniElement; destroy: () => void };
    };
    const readCalls = () =>
      ((globalThis as { __missionPopoverCalls?: RecordedPopoverCall[] }).__missionPopoverCalls ?? []);
    const readAnalytics = () =>
      ((globalThis as { __missionAnalytics?: Array<{ name: string; args: unknown[] }> }).__missionAnalytics ?? []);
    const hasProtectiveTravel = (call: RecordedPopoverCall) =>
      [...call.options.groups.primary, ...call.options.groups.secondary].some(
        (item) => item.preset.id === 'protective-travel',
      );

    // 1. Pro user without Focus: excluded on auto, included on manual
    setMissionAccess({ premium: true, tierResolved: true });
    const proNoFocus = createMissionHarness({ focusAllowed: false });
    proNoFocus.manager.setupMissionPresets();
    await proNoFocus.manager.openMissionPresetPopover(null, false, 'auto');
    assert.equal(
      hasProtectiveTravel(readCalls().at(-1)!),
      false,
      'auto prompt must hide protective-travel for Pro users without Focus',
    );

    await proNoFocus.manager.openMissionPresetPopover(null, false, 'manual');
    assert.equal(
      hasProtectiveTravel(readCalls().at(-1)!),
      true,
      'manual picker must still allow Pro users to discover protective-travel',
    );
    proNoFocus.manager.closeMissionPresetPopover();

    // 2. Entitled Focus user: included even on auto
    const proFocus = createMissionHarness({ focusAllowed: true });
    proFocus.manager.setupMissionPresets();
    await proFocus.manager.openMissionPresetPopover(null, false, 'auto');
    assert.equal(
      hasProtectiveTravel(readCalls().at(-1)!),
      true,
      'Focus-entitled accounts must see protective-travel',
    );
    proFocus.manager.closeMissionPresetPopover();

    // 3. Outside click logs telemetry without setting permanent dismissal
    resetMissionGlobals();
    setMissionAccess({ premium: false, tierResolved: true });
    const dismissHarness = createMissionHarness({ focusAllowed: false });
    dismissHarness.manager.setupMissionPresets();
    await dismissHarness.manager.openMissionPresetPopover(null, false, 'auto');
    await wait(10); // let the setTimeout(..., 0) outside-click listener register
    const outsideEl = document.createElement('div');
    document.body.appendChild(outsideEl);
    const outsideClick = new Event('click');
    Object.defineProperty(outsideClick, 'target', { value: outsideEl });
    document.dispatchEvent(outsideClick);
    assert.equal(isMissionPresetPromptDismissed(), false, 'outside click must not permanently dismiss');
    assert.deepEqual(
      readAnalytics().filter((entry) => entry.name === 'trackMissionPickerDismissed'),
      [{ name: 'trackMissionPickerDismissed', args: ['auto', 'desktop', 'outside'] }],
    );
    dismissHarness.manager.closeMissionPresetPopover();

    // 4. Escape on the real popover element, close, and keep-default each persist dismissal
    for (const reason of ['escape', 'close', 'keep-default'] as const) {
      resetMissionGlobals();
      const harness = createMissionHarness({ focusAllowed: false });
      harness.manager.setupMissionPresets();
      await harness.manager.openMissionPresetPopover(null, true, 'auto');
      const latest = readCalls().at(-1)!;
      if (reason === 'escape') {
        const escapeEvent = new Event('keydown');
        Object.defineProperty(escapeEvent, 'key', { value: 'Escape' });
        latest.handle.element.dispatchEvent(escapeEvent);
      } else {
        latest.options.onDismiss(reason);
      }
      assert.equal(isMissionPresetPromptDismissed(), true, `${reason} must persist permanent dismissal`);
      assert.deepEqual(
        readAnalytics().filter((entry) => entry.name === 'trackMissionPickerDismissed'),
        [{ name: 'trackMissionPickerDismissed', args: ['auto', 'mobile', reason] }],
      );
      harness.manager.closeMissionPresetPopover();
    }
  });

  it('opens the WebMCP mission picker from the visible trigger', () => {
    const opened: Array<{ id: string | undefined; mobile: unknown }> = [];

    const desktop = createMissionHarness();
    desktop.manager.setupMissionPresets();
    desktop.manager.openMissionPresetPopover = (anchor: unknown, mobile: unknown) => {
      opened.push({ id: (anchor as { id?: string } | null)?.id, mobile });
    };
    desktop.manager.openMissionPresetPickerForWebMcp();
    assert.deepEqual(opened, [{ id: 'missionPresetBtn', mobile: false }]);

    opened.length = 0;
    const mobileHarness = createMissionHarness({ mobile: true });
    mobileHarness.manager.setupMissionPresets();
    const mobileItem = document.createElement('button');
    mobileItem.id = 'mobileMenuMission';
    document.body.appendChild(mobileItem);
    mobileHarness.manager.openMissionPresetPopover = (anchor: unknown, mobile: unknown) => {
      opened.push({ id: (anchor as { id?: string } | null)?.id, mobile });
    };
    mobileHarness.manager.openMissionPresetPickerForWebMcp();
    assert.deepEqual(
      opened,
      [{ id: 'mobileMenuMission', mobile: true }],
      'mobile WebMCP opens should use the menu trigger and mobile popover mode',
    );
  });

  it('defines protective-travel on the full variant, behind the focus entitlement, asking for countries', () => {
    const preset = MISSION_PRESETS.find((p) => p.id === 'protective-travel');
    assert.ok(preset, 'protective-travel preset missing');
    assert.deepEqual(preset!.variants, ['full']);
    assert.equal(preset!.requiresFocus, true);
    assert.equal(preset!.asksForCountries, true);
    // The issue's list: map, live news, advisories, unrest, weather and natural
    // hazards, aviation, health, internet outages, webcams, instability,
    // keyword monitors. Unrest, weather and hazards have no panel; they are layers.
    for (const key of [
      'map', 'live-news', 'security-advisories', 'airline-intel', 'disease-outbreaks',
      'internet-disruptions', 'live-webcams', 'cii', 'monitors',
    ]) {
      assert.ok(preset!.panels.includes(key), `protective-travel is missing panel ${key}`);
    }
    for (const layer of ['protests', 'weather', 'natural', 'flights', 'outages'] as const) {
      assert.ok(preset!.layers.includes(layer), `protective-travel is missing layer ${layer}`);
    }
    for (const key of preset!.panels) {
      if (key !== 'map') assert.ok(key in ALL_PANELS, `protective-travel panel '${key}' not in ALL_PANELS`);
    }
  });

  it('asks Country Watcher users for countries but does not gate it', () => {
    const preset = MISSION_PRESETS.find((p) => p.id === 'country-watcher');
    assert.equal(preset!.asksForCountries, true);
    assert.notEqual(preset!.requiresFocus, true, 'Country Watcher stays available to every plan');
  });

  it('offers no other preset a country prompt or a focus gate', () => {
    for (const preset of MISSION_PRESETS) {
      if (preset.id === 'country-watcher' || preset.id === 'protective-travel') continue;
      assert.notEqual(preset.asksForCountries, true, `${preset.id} must not ask for countries`);
      assert.notEqual(preset.requiresFocus, true, `${preset.id} must not require the focus entitlement`);
    }
  });

  it('defines country-watcher with the verified panel keys and no variant gate', () => {
    const preset = MISSION_PRESETS.find((p) => p.id === 'country-watcher');
    assert.ok(preset, 'country-watcher preset missing');
    // KTD6: keys verified against the FULL catalog — displacement is the
    // UNHCR panel (there is no `unhcr` key) and there is no `world-news`.
    assert.deepEqual(preset!.panels, [
      'map', 'live-news', 'cii', 'strategic-risk', 'sanctions-pressure',
      'security-advisories', 'gdelt-intel', 'displacement',
      'population-exposure', 'economic',
    ]);
    for (const key of preset!.panels) {
      if (key === 'map') continue;
      assert.ok(key in ALL_PANELS, `country-watcher panel '${key}' not in ALL_PANELS`);
    }
    assert.equal(preset!.variants, undefined, 'country-watcher must be offered on every variant');
  });

  it('tags agent-applied presets and suppresses the panel views they trigger', async () => {
    const { manager } = createMissionHarness();
    (globalThis as { __missionAnalytics?: unknown[] }).__missionAnalytics = [];

    (manager as unknown as { applyMissionPreset(id: string, source?: 'user' | 'agent'): void })
      .applyMissionPreset('crisis-desk', 'agent');
    await waitForMissionTimers();

    const emitted = ((globalThis as { __missionAnalytics?: Array<{ name: string; args: unknown[] }> }).__missionAnalytics ?? []);
    const selected = emitted.filter((call) => call.name === 'trackMissionSelected');
    assert.deepEqual(selected.map((call) => call.args), [['crisis-desk', 'agent']]);
    const suppressed = emitted
      .filter((call) => call.name === 'suppressNextAgentPanelView')
      .map((call) => call.args[0]);
    assert.ok(suppressed.length > 0, 'agent apply must suppress the panel views it triggers');
    assert.ok(suppressed.includes('cii'),
      "crisis-desk enables 'cii' — its agent-triggered mount must not count as a human panel view");
  });

  it('applies a preset through the real manager path and resets state, storage, layers, map view, and URL to defaults', async () => {
    const { ctx, callbacks, manager } = createMissionHarness();
    const baselineWorkspace = defaultWorkspacePanelKeys('full');
    const baselineLayers = activeLayers(DEFAULT_MAP_LAYERS);

    (globalThis as { __missionAnalytics?: unknown[] }).__missionAnalytics = [];
    manager.applyMissionPreset('supply-chain-risk');
    await waitForMissionTimers();

    // The funnel emission is part of the apply contract: mission-selected
    // fires through the real pipeline with the user source, and a user apply
    // must NOT suppress panel views (that guard is agent-only).
    const emitted = ((globalThis as { __missionAnalytics?: Array<{ name: string; args: unknown[] }> }).__missionAnalytics ?? []);
    const selected = emitted.filter((call) => call.name === 'trackMissionSelected');
    assert.deepEqual(selected.map((call) => call.args), [['supply-chain-risk', 'user']]);
    assert.equal(emitted.some((call) => call.name === 'suppressNextAgentPanelView'), false);

    assert.equal(ctx.panelSettings['supply-chain']?.enabled, true);
    assert.equal(ctx.panelSettings.markets?.enabled, true);
    assert.equal(ctx.panelSettings['live-news']?.enabled, false);
    assert.deepEqual(callbacks.appliedOrders[0]?.slice(0, 3), ['supply-chain', 'hormuz-tracker', 'cascade']);
    assert.equal(localStorage.getItem(MISSION_PRESET_STORAGE_KEY), 'supply-chain-risk');
    assert.deepEqual(readJsonStorage<string[]>('panel-order'), callbacks.appliedOrders[0]);
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').tradeRoutes, true);
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').resilienceScore, true);
    assert.deepEqual(ctx.map.calls.setView.at(-1), { view: 'global', zoom: 2.3 });
    assert.equal(ctx.map.calls.setTimeRange.at(-1), '7d');
    assert.equal(callbacks.waitForAisCalls, 1, 'AIS layer enable should initialize the AIS stream path');
    assert.ok(
      callbacks.applyPanelSettingsCalls >= 1,
      'a preset that flips panels must push them onto the live dashboard, not just persist them (#6379)',
    );
    assert.ok(callbacks.loadDataForLayer.includes('tradeRoutes'), 'newly enabled non-AIS layers should load data');
    assert.ok(
      ((globalThis as { __missionAnalytics?: Array<{ name: string; args: unknown[] }> }).__missionAnalytics ?? [])
        .some((entry) => entry.name === 'trackMapLayerToggle' && entry.args[0] === 'tradeRoutes' && entry.args[1] === true),
      'programmatic layer analytics should be emitted for apply transitions',
    );
    assert.equal(latestUrl().searchParams.get('layers')?.includes('tradeRoutes'), true);

    manager.resetMissionPreset();
    await waitForMissionTimers();

    assert.equal(localStorage.getItem(MISSION_PRESET_STORAGE_KEY), null);
    assert.deepEqual(enabledWorkspacePanelKeys(ctx.panelSettings), baselineWorkspace);
    assert.deepEqual(activeLayers(ctx.mapLayers), baselineLayers);
    assert.deepEqual(readJsonStorage<string[]>('panel-order'), VARIANT_DEFAULTS.full.filter((key) => key !== 'map'));
    assert.deepEqual(activeLayers(readJsonStorage<MapLayers>('worldmonitor-layers')), baselineLayers);
    assert.deepEqual(callbacks.appliedOrders.at(-1), VARIANT_DEFAULTS.full.filter((key) => key !== 'map'));
    assert.deepEqual(ctx.map.calls.setView.at(-1), { view: 'global', zoom: undefined });
    assert.equal(ctx.map.calls.setTimeRange.at(-1), '7d');
    assert.ok(callbacks.stopLayerActivity.includes('tradeRoutes'), 'reset should stop layers the preset enabled');
    assert.deepEqual((globalThis as { __missionAis?: string[] }).__missionAis, ['init', 'disconnect']);
    assert.equal(latestUrl().searchParams.get('view'), 'global');
    assert.equal(latestUrl().searchParams.get('timeRange'), '7d');
    assert.deepEqual((latestUrl().searchParams.get('layers') ?? '').split(',').sort(), baselineLayers);
  });

  it('filters renderer-incompatible preset layers before persisting or running side effects on the mobile fallback renderer', async () => {
    const { ctx, callbacks, manager } = createMissionHarness({
      mobile: true,
      map: makeMapSpy({ isDeckGLActive: false }),
    });

    manager.applyMissionPreset('supply-chain-risk');
    await waitForMissionTimers();

    assert.equal(ctx.mapLayers.resilienceScore, false);
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').resilienceScore, false);
    assert.equal(ctx.mapLayers.tradeRoutes, true);
    assert.ok(callbacks.loadDataForLayer.includes('tradeRoutes'));
    assert.equal(callbacks.loadDataForLayer.includes('resilienceScore'), false);
    assert.equal(callbacks.stopLayerActivity.includes('resilienceScore'), false);
  });

  for (const action of ['applyMissionPreset', 'applyMissionPresetForWebMcp', 'resetMissionPreset'] as const) {
    for (const access of [
      { label: 'settled free', premium: false, tierResolved: true, fallback: false, capped: true },
      { label: 'pending', premium: false, tierResolved: false, fallback: false, capped: false },
      { label: 'fallback free', premium: false, tierResolved: false, fallback: true, capped: true },
      { label: 'Pro', premium: true, tierResolved: true, fallback: false, capped: false },
      { label: 'Pro during fallback', premium: true, tierResolved: false, fallback: true, capped: false },
    ]) {
      it(`${action} commits the correct panel limit for ${access.label}`, () => {
        setMissionAccess(access);
        let rendered: Record<string, PanelConfig> | undefined;
        const { ctx, manager } = createMissionHarness({
          freeTierFallback: access.fallback,
          onApplyPanels: (settings) => {
            rendered = structuredClone(settings);
            assert.deepEqual(readJsonStorage('worldmonitor-panels'), settings,
              'the same selection must be persisted before rendering');
          },
        });
        // Retained MCP panels count toward the cap and can overflow a small mission.
        for (let i = 0; i < FREE_MAX_PANELS; i++) {
          ctx.panelSettings[`mcp-feed-${i}`] = { name: `Feed ${i}`, enabled: true, priority: 99 };
        }
        const candidate = action === 'resetMissionPreset'
          ? resetMissionPresetState(ctx.panelSettings).panelSettings
          : applyMissionPresetToState('crisis-desk', ctx.panelSettings).panelSettings;
        assert.ok(countFreePanelCapUsage(candidate) > FREE_MAX_PANELS);
        manager[action]('crisis-desk');
        assert.deepEqual(rendered, ctx.panelSettings);
        assert.equal(ctx.panelSettings.map?.enabled, true);
        if (access.capped) {
          assert.equal(countFreePanelCapUsage(ctx.panelSettings), FREE_MAX_PANELS);
          assert.equal(ctx.panelSettings['cw-market-note']?.enabled, false);
          assert.equal(ctx.panelSettings['cw-market-note']?.proGated, true);
          assert.deepEqual(enabledPanelKeys(restoreProGatedPanels(ctx.panelSettings)), enabledPanelKeys(candidate),
            'an upgrade can restore the panels disabled by this gate');
        } else {
          assert.deepEqual(ctx.panelSettings, candidate, 'Pro and pending layouts keep the exact mission selection');
        }
      });
    }
  }

  it('caps the live reset even when storage writes fail', () => {
    setMissionAccess({ premium: false, tierResolved: true });
    const storage = new MemoryStorage();
    storage.throwOnSet = true;
    let renderedCount = -1;
    const { ctx, manager } = createMissionHarness({
      storage,
      onApplyPanels: (settings) => { renderedCount = countFreePanelCapUsage(settings); },
    });
    // Retained MCP panels survive reset and push the candidate past FREE_MAX_PANELS.
    for (let i = 0; i < FREE_MAX_PANELS; i++) {
      ctx.panelSettings[`mcp-feed-${i}`] = { name: `Feed ${i}`, enabled: true, priority: 99 };
    }
    manager.resetMissionPreset();
    assert.equal(countFreePanelCapUsage(ctx.panelSettings), FREE_MAX_PANELS);
    assert.equal(renderedCount, FREE_MAX_PANELS);
  });

  it('sanitizes locked mission layers only for settled free users or the bounded fallback', () => {
    setMissionAccess({ premium: false, tierResolved: false });
    const pending = createMissionHarness();
    pending.manager.applyMissionPreset('supply-chain-risk');
    assert.equal(pending.ctx.mapLayers.resilienceScore, true,
      'pending auth must preserve a possible Pro user\'s layer state');
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').resilienceScore, true);
    assert.equal(pending.ctx.map.calls.setLayers.at(-1)?.resilienceScore, true);

    setMissionAccess({ premium: false, tierResolved: true });
    const settled = createMissionHarness();
    settled.manager.applyMissionPreset('supply-chain-risk');
    assert.equal(settled.ctx.mapLayers.resilienceScore, false,
      'settled free users must not persist the locked layer');
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').resilienceScore, false);
    assert.equal(settled.ctx.map.calls.setLayers.at(-1)?.resilienceScore, false);

    setMissionAccess({ premium: false, tierResolved: false });
    const fallback = createMissionHarness({ freeTierFallback: true });
    fallback.manager.applyMissionPreset('supply-chain-risk');
    assert.equal(fallback.ctx.mapLayers.resilienceScore, false,
      'the bounded fallback must heal stale locked state when auth never settles');
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').resilienceScore, false);
    assert.equal(fallback.ctx.map.calls.setLayers.at(-1)?.resilienceScore, false);

    setMissionAccess({ premium: true, tierResolved: false });
    const premium = createMissionHarness({ freeTierFallback: true });
    premium.manager.applyMissionPreset('supply-chain-risk');
    assert.equal(premium.ctx.mapLayers.resilienceScore, true,
      'fallback must not strip a premium user\'s layer');
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').resilienceScore, true);
    assert.equal(premium.ctx.map.calls.setLayers.at(-1)?.resilienceScore, true);
  });

  it('filters AIS before persisting a mission preset when AIS is not configured', async () => {
    (globalThis as { __missionAisConfigured?: boolean }).__missionAisConfigured = false;
    const { ctx, callbacks, manager } = createMissionHarness();

    manager.applyMissionPreset('supply-chain-risk');
    await waitForMissionTimers();

    assert.equal(ctx.mapLayers.ais, false);
    assert.equal(readJsonStorage<MapLayers>('worldmonitor-layers').ais, false);
    assert.equal(callbacks.waitForAisCalls, 0);
    assert.deepEqual((globalThis as { __missionAis?: string[] }).__missionAis, undefined);
    assert.equal((latestUrl().searchParams.get('layers') ?? '').split(',').includes('ais'), false);
    assert.equal(ctx.mapLayers.tradeRoutes, true);
  });

  it('still applies in-memory panel order and reset order when storage writes fail', async () => {
    const storage = new MemoryStorage();
    storage.throwOnSet = true;
    const { ctx, callbacks, manager } = createMissionHarness({ storage });

    assert.doesNotThrow(() => manager.applyMissionPreset('macro-market-watch'));
    await waitForMissionTimers();

    assert.equal(ctx.panelSettings.markets?.enabled, true);
    assert.deepEqual(callbacks.appliedOrders[0]?.slice(0, 4), ['markets', 'heatmap', 'market-breadth', 'earnings-calendar']);
    assert.equal(localStorage.getItem(MISSION_PRESET_STORAGE_KEY), null);

    assert.doesNotThrow(() => manager.resetMissionPreset());
    await waitForMissionTimers();

    assert.deepEqual(enabledWorkspacePanelKeys(ctx.panelSettings), defaultWorkspacePanelKeys('full'));
    assert.deepEqual(callbacks.appliedOrders.at(-1), VARIANT_DEFAULTS.full.filter((key) => key !== 'map'));
  });

  it('restores prior ultra-wide bottom-panel IDs when a WebMCP preset apply fails after persist', async () => {
    const { ctx, callbacks, manager } = createMissionHarness();
    const priorOrder = ['live-news', 'markets', 'conflicts'];
    const priorBottom = ['markets'];
    localStorage.setItem('panel-order', JSON.stringify(priorOrder));
    localStorage.setItem('panel-order-bottom-set', JSON.stringify(priorBottom));

    let failOnce = true;
    const originalRefresh = ctx.unifiedSettings.refreshPanelToggles.bind(ctx.unifiedSettings);
    ctx.unifiedSettings.refreshPanelToggles = () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('commit failed after persist');
      }
      originalRefresh();
    };

    assert.throws(
      () => manager.applyMissionPresetForWebMcp('supply-chain-risk'),
      /commit failed after persist/,
    );

    assert.deepEqual(readJsonStorage<string[]>('panel-order'), priorOrder);
    assert.deepEqual(readJsonStorage<string[]>('panel-order-bottom-set'), priorBottom);
    assert.deepEqual(
      callbacks.appliedOrderArgs.at(-1),
      priorOrder,
      'rollback must pass the snapshotted panel order directly to applySavedPanelOrder',
    );
    assert.deepEqual(
      callbacks.appliedBottomArgs.at(-1),
      priorBottom,
      'rollback must preserve the snapshotted bottom-panel set',
    );
    await waitForMissionTimers();
  });

  it('restores legacy bottom-panel IDs when -bottom-set is absent during WebMCP rollback', async () => {
    const { ctx, manager } = createMissionHarness();
    const priorOrder = ['live-news', 'markets'];
    const priorBottom = ['live-news'];
    localStorage.setItem('panel-order', JSON.stringify(priorOrder));
    localStorage.setItem('panel-order-bottom', JSON.stringify(priorBottom));

    let failOnce = true;
    ctx.unifiedSettings.refreshPanelToggles = () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('commit failed after persist');
      }
    };

    assert.throws(
      () => manager.applyMissionPresetForWebMcp('macro-market-watch'),
      /commit failed after persist/,
    );

    assert.deepEqual(readJsonStorage<string[]>('panel-order'), priorOrder);
    assert.deepEqual(readJsonStorage<string[]>('panel-order-bottom-set'), priorBottom);
    await waitForMissionTimers();
  });
});

describe('mission presets that ask for countries (#10453)', () => {
  it('opens the focus editor after Country Watcher is applied, for a plan that can set a focus', async () => {
    const { manager, callbacks } = createMissionHarness({ focusAllowed: true });
    manager.applyMissionPreset('country-watcher');
    await waitForMissionTimers();
    assert.equal(loadStoredMissionPreset()?.id, 'country-watcher');
    assert.equal(callbacks.focusPrompts, 1);
    assert.equal(callbacks.focusGates, 0);
  });

  it('applies Country Watcher without a prompt or a gate for a plan that cannot set a focus', async () => {
    const { manager, callbacks } = createMissionHarness({ focusAllowed: false });
    manager.applyMissionPreset('country-watcher');
    await waitForMissionTimers();
    assert.equal(loadStoredMissionPreset()?.id, 'country-watcher');
    assert.equal(callbacks.focusPrompts, 0);
    assert.equal(callbacks.focusGates, 0);
  });

  it('applies Protective Travel and asks for the countries for an entitled plan', async () => {
    const { manager, callbacks } = createMissionHarness({ focusAllowed: true });
    manager.applyMissionPreset('protective-travel');
    await waitForMissionTimers();
    assert.equal(loadStoredMissionPreset()?.id, 'protective-travel');
    assert.equal(callbacks.focusPrompts, 1);
    assert.equal(callbacks.focusGates, 0);
  });

  it('does not apply Protective Travel for a plan without the entitlement, and shows the gate', async () => {
    const { manager, callbacks, ctx } = createMissionHarness({ focusAllowed: false });
    const before = structuredClone(ctx.panelSettings);
    manager.applyMissionPreset('protective-travel');
    await waitForMissionTimers();
    assert.equal(loadStoredMissionPreset(), null);
    assert.deepEqual(ctx.panelSettings, before, 'a refused preset must not touch the layout');
    assert.equal(callbacks.applyPanelSettingsCalls, 0);
    assert.equal(callbacks.focusPrompts, 0);
    assert.equal(callbacks.focusGates, 1);
  });

  it('never opens a dialog when an agent applies a preset, and still refuses an unentitled travel preset', async () => {
    const entitled = createMissionHarness({ focusAllowed: true });
    entitled.manager.applyMissionPreset('protective-travel', 'agent');
    await waitForMissionTimers();
    assert.equal(loadStoredMissionPreset()?.id, 'protective-travel');
    assert.equal(entitled.callbacks.focusPrompts, 0);

    const unentitled = createMissionHarness({ focusAllowed: false });
    unentitled.manager.applyMissionPreset('protective-travel', 'agent');
    await waitForMissionTimers();
    assert.equal(loadStoredMissionPreset(), null);
    assert.equal(unentitled.callbacks.focusGates, 1);
  });

  it('leaves presets that do not ask for countries alone', async () => {
    const { manager, callbacks } = createMissionHarness({ focusAllowed: true });
    manager.applyMissionPreset('supply-chain-risk');
    await waitForMissionTimers();
    assert.equal(callbacks.focusPrompts, 0);
    assert.equal(callbacks.focusGates, 0);
  });

  it('defers the mission Undo toast until FocusEditor completes when a preset asks for countries', async () => {
    type ToastCall = { message: string; durationMs?: number; action?: { label: string; onClick: () => void } };
    const readToasts = () => ((globalThis as { __missionToastCalls?: ToastCall[] }).__missionToastCalls ?? []);

    const { manager, callbacks } = createMissionHarness({ focusAllowed: true });
    manager.applyMissionPreset('country-watcher');
    assert.equal(callbacks.focusPrompts, 1);
    assert.equal(readToasts().length, 0, 'Undo toast must wait until FocusEditor closes');

    callbacks.focusPromptCompletions[0]?.();
    const lastToast = readToasts().at(-1);
    assert.equal(lastToast?.message, 'Mission preset applied: Track a Country');
    assert.equal(lastToast?.durationMs, 8000);
    assert.equal(lastToast?.action?.label, 'Undo');
    await waitForMissionTimers();
  });
});

describe('mission preset Undo and WebMCP mapCenter tracking (#12519)', () => {
  type ToastCall = { message: string; durationMs?: number; action?: { label: string; onClick: () => void } };
  const readToasts = () => ((globalThis as { __missionToastCalls?: ToastCall[] }).__missionToastCalls ?? []);

  it('restores panels, layers, live DOM panel order, bottom set, map view/center, and preset on Undo', async () => {
    const map = makeMapSpy({ center: { lat: 48.85, lon: 2.35 } });
    const { ctx, callbacks, manager } = createMissionHarness({ map });

    // No panel-order in localStorage yet: snapshot must fall back to the live DOM grids.
    const panelsGrid = document.createElement('div');
    panelsGrid.id = 'panelsGrid';
    for (const key of ['markets', 'live-news', 'conflicts']) {
      const el = document.createElement('div');
      el.dataset.panel = key;
      panelsGrid.appendChild(el);
    }
    const bottomGrid = document.createElement('div');
    bottomGrid.id = 'mapBottomGrid';
    const bottomEl = document.createElement('div');
    bottomEl.dataset.panel = 'heatmap';
    bottomGrid.appendChild(bottomEl);
    document.body.appendChild(panelsGrid);
    document.body.appendChild(bottomGrid);

    const priorPanels = structuredClone(ctx.panelSettings);
    const priorLayers = { ...ctx.mapLayers };

    manager.applyMissionPreset('macro-market-watch');
    const toast = readToasts().at(-1);
    assert.equal(toast?.message, 'Mission preset applied: Markets & Macro');
    assert.equal(toast?.action?.label, 'Undo');
    assert.equal(loadStoredMissionPreset()?.id, 'macro-market-watch');

    toast!.action!.onClick();
    assert.deepEqual(ctx.panelSettings, priorPanels);
    assert.deepEqual(ctx.mapLayers, priorLayers);
    assert.equal(loadStoredMissionPreset(), null);
    assert.deepEqual(callbacks.appliedOrderArgs.at(-1), ['markets', 'live-news', 'conflicts', 'heatmap']);
    assert.deepEqual(callbacks.appliedBottomArgs.at(-1), ['heatmap']);
    assert.deepEqual(map.calls.setCenter.at(-1), { lat: 48.85, lon: 2.35, zoom: 2.3 });
    assert.equal(readToasts().at(-1)?.message, 'Previous layout restored');

    await waitForMissionTimers();
    assert.equal(callbacks.loadAllDataCalls, 0, 'Undo must cancel the pending mission data refresh timer');
  });

  it('undoes to the order on screen when the stored order is another window\'s tab', async () => {
    const { ctx, callbacks, manager } = createMissionHarness();
    localStorage.setItem('panel-order', JSON.stringify(['conflicts', 'markets']));
    localStorage.setItem('panel-order-bottom-set', JSON.stringify(['conflicts']));
    (ctx as { liveLayout?: unknown }).liveLayout = { isForeign: () => true, save: () => true };
    const panelsGrid = document.createElement('div');
    panelsGrid.id = 'panelsGrid';
    for (const key of ['markets', 'live-news', 'conflicts']) {
      const el = document.createElement('div');
      el.dataset.panel = key;
      panelsGrid.appendChild(el);
    }
    document.body.appendChild(panelsGrid);

    manager.applyMissionPreset('macro-market-watch');
    readToasts().at(-1)!.action!.onClick();
    assert.deepEqual(callbacks.appliedOrderArgs.at(-1), ['markets', 'live-news', 'conflicts']);
    assert.deepEqual(callbacks.appliedBottomArgs.at(-1), []);
    await waitForMissionTimers();
  });

  it('guards Undo across tab switches, supports resetMissionPreset Undo, and ignores destroyed instances', async () => {
    const { ctx, callbacks, manager } = createMissionHarness({ activeTabId: 'tab-a' });
    manager.applyMissionPreset('supply-chain-risk');
    assert.equal(loadStoredMissionPreset()?.id, 'supply-chain-risk');

    manager.resetMissionPreset();
    assert.equal(loadStoredMissionPreset(), null);
    const resetToast = readToasts().at(-1);
    assert.equal(resetToast?.message, 'Mission preset reset');
    assert.equal(resetToast?.action?.label, 'Undo');

    // Switching tabs blocks Undo and re-shows the Undo prompt until back on the original tab.
    callbacks.setActiveTabId('tab-b');
    resetToast!.action!.onClick();
    assert.equal(loadStoredMissionPreset(), null);
    const mismatchToast = readToasts().at(-1);
    assert.equal(mismatchToast?.message, 'Switch back to the original tab to undo');
    assert.equal(mismatchToast?.action?.label, 'Undo');

    // Returning to the original tab lets Undo restore the prior mission preset.
    callbacks.setActiveTabId('tab-a');
    mismatchToast!.action!.onClick();
    assert.equal(loadStoredMissionPreset()?.id, 'supply-chain-risk');
    assert.equal(readToasts().at(-1)?.message, 'Previous layout restored');

    // Clicking Undo after teardown must be a no-op.
    manager.applyMissionPreset('macro-market-watch');
    const destroyedToast = readToasts().at(-1);
    ctx.isDestroyed = true;
    const beforeCalls = callbacks.applyPanelSettingsCalls;
    destroyedToast!.action!.onClick();
    assert.equal(callbacks.applyPanelSettingsCalls, beforeCalls);
    await waitForMissionTimers();
  });

  it('offers Undo on agent-applied presets and reports mapCenter changes in applyMissionPresetForWebMcp', async () => {
    const map = makeMapSpy({ center: { lat: 20, lon: 0 } });
    const { manager } = createMissionHarness({ map });

    // Apply once so preset, panels, layers, view, zoom, and timeRange already match.
    manager.applyMissionPresetForWebMcp('macro-market-watch');
    const firstToast = readToasts().at(-1);
    assert.equal(firstToast?.action?.label, 'Undo');

    // Pan only the map center without changing view/zoom/panels/layers/preset.
    map.setCenter(35.68, 139.69);
    const outcome = manager.applyMissionPresetForWebMcp('macro-market-watch') as unknown as {
      changed: boolean;
      priorPresetId: string | null;
    };
    assert.equal(outcome.priorPresetId, 'macro-market-watch');
    assert.equal(outcome.changed, true, 'WebMCP apply must report changed=true when only mapCenter changed');
    await waitForMissionTimers();
  });
});
