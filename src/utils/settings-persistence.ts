export interface ExportedSettings {
  version: number;
  timestamp: string;
  variant: string;
  data: Record<string, string>;
}

export interface ImportResult {
  success: boolean;
  keysImported: number;
  error?: string;
}

import { CLOUD_SYNC_KEYS, LIVE_LAYOUT_TAB_KEY } from './sync-keys';
import { invalidatePanelStorageCacheForKeys } from './panel-storage';
import { safeStorageRemove, safeStorageSnapshot } from './safe-storage';
import { EXPLICIT_LOCALE_KEY, stripQueryLanguage } from './i18n-url';
import { PINNED_WEBCAMS_KEY, normalizePinnedWebcamsPreference } from '../../shared/pinned-webcams';

const MAX_IMPORT_SIZE_BYTES = 5 * 1024 * 1024;

const WORLD_CLOCK_KEY = 'worldmonitor-world-clock-cities';

const SETTINGS_KEYS: readonly string[] = [
  ...CLOUD_SYNC_KEYS,
  // device-local / export-only (excluded from cloud sync)
  'worldmonitor-live-channels',
  'worldmonitor-active-channel',
  'worldmonitor-runtime-feature-toggles',
  'wm-globe-render-scale',
  'wm-live-streams-always-on',
  'worldmonitor-webcam-prefs',
  'worldmonitor-disabled-feeds-schema',
  'map-height',
  'map-height-mode',
  'map-split-height',
  'map-col-width',
  'map-side',
  'map-pinned',
  'mobile-map-collapsed',
  'positive-threshold',
  EXPLICIT_LOCALE_KEY,
  'wm-map-news-flash',
  'wm-badge-animation',
  'wm-alert-popup-enabled',
  'worldmonitor-panel-collapsed',
  WORLD_CLOCK_KEY,
  'worldmonitor-trending-config-v1',
  'telegram:watchlist:v1',
  'wm-webcam-marker-mode',
  'worldmonitor-mission-preset-v1',
];

// Each news panel's own sort order (NewsPanel.sortStorageKey).
const NEWS_SORT_KEY_RE = /^wm_sort_(?:full|tech|finance|commodity|energy|happy)_[\w-]{1,64}$/;

// App.ts switches on each language's own sources once and then sets this
// marker. It travels with the language, or the first start after an import
// would switch on sources that the same backup lists as off.
const LOCALE_BOOST_KEY_RE = /^worldmonitor-locale-boost-[a-z]{2,3}$/;

// src/services/tab-store.ts keeps two per-variant keys: the dashboard tabs
// (`worldmonitor-tabs-v1:<variant>`) and the panels new tabs start with
// (`worldmonitor-new-tab-panels-v1:<variant>`). Without this pattern an
// export/import cycle restored the active layout and silently dropped every
// other workspace (#9372).
type TabStoreKeyFamily = 'worldmonitor-tabs-v1' | 'worldmonitor-new-tab-panels-v1';
const TAB_STORE_KEY_RE =
  /^(worldmonitor-tabs-v1|worldmonitor-new-tab-panels-v1):(?:full|tech|finance|commodity|energy|happy)$/;

function tabStoreKeyFamily(key: string): TabStoreKeyFamily | null {
  return (TAB_STORE_KEY_RE.exec(key)?.[1] as TabStoreKeyFamily | undefined) ?? null;
}

function isSettingsKey(key: string): boolean {
  return SETTINGS_KEYS.includes(key)
    || /^(?:worldmonitor-panels|worldmonitor-layers|worldmonitor-disabled-feeds)-(?:full|tech|finance|commodity|energy|happy)$/.test(key)
    || NEWS_SORT_KEY_RE.test(key)
    || LOCALE_BOOST_KEY_RE.test(key)
    || tabStoreKeyFamily(key) !== null;
}

// Live state that is only written back to storage lazily must be flushed
// before an export reads storage. The dashboard tab snapshot is the case that
// motivated this: the ACTIVE tab's stored snapshot is refreshed only when the
// user switches away (PanelLayoutManager.snapshotActiveTab), so exporting
// while on a tab captured the layout as it was at the last switch, not as it
// is now. Owners register here; the standalone settings window has no owner
// and exports whatever storage holds.
const exportFlushHooks = new Map<() => void, ReadonlySet<string>>();

/** Flush live state before export, until an import replaces one of its stored keys. */
export function registerSettingsExportFlush(flush: () => void, persistedKeys: readonly string[]): () => void {
  exportFlushHooks.set(flush, new Set(persistedKeys));
  return () => { exportFlushHooks.delete(flush); };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const DISABLED_FEEDS_KEY_RE = /^worldmonitor-disabled-feeds(?:-(?:full|tech|finance|commodity|energy|happy))?$/;

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** The names a stored source list still holds, or null when it holds none and is not a saved []. */
function usableSourceNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names = value.filter((name): name is string => typeof name === 'string');
  return names.length > 0 || value.length === 0 ? names : null;
}

function isMonitorList(value: unknown): boolean {
  return Array.isArray(value) && value.every(monitor =>
    isRecord(monitor)
    && typeof monitor.id === 'string'
    && typeof monitor.color === 'string'
    && Array.isArray(monitor.keywords)
    && monitor.keywords.every(keyword => typeof keyword === 'string')
    && (monitor.name === undefined || typeof monitor.name === 'string')
    && (monitor.lat === undefined || (typeof monitor.lat === 'number' && Number.isFinite(monitor.lat)))
    && (monitor.lon === undefined || (typeof monitor.lon === 'number' && Number.isFinite(monitor.lon))),
  );
}

function validateSetting(key: string, raw: string, policies: {
  MAX_IMPORTED: number; MAX_INSTRUCTIONS_LEN: number;
  MAP_THEME_OPTIONS: Record<string, { value: string }[]>;
  STREAM_QUALITY_OPTIONS: readonly { value: string }[];
}): void {
  const { MAX_IMPORTED, MAX_INSTRUCTIONS_LEN, MAP_THEME_OPTIONS, STREAM_QUALITY_OPTIONS } = policies;
  const invalid = (): never => { throw new Error(`Invalid setting: ${key}`); };
  if (key === 'worldmonitor-theme' && !['auto', 'dark', 'light'].includes(raw)) invalid();
  if (key === 'wm-map-provider' && !Object.prototype.hasOwnProperty.call(MAP_THEME_OPTIONS, raw)) invalid();
  if (key === 'wm-stream-quality' && !STREAM_QUALITY_OPTIONS.some(option => option.value === raw)) invalid();
  if (key.startsWith('wm-map-theme:')) {
    const provider = key.slice('wm-map-theme:'.length) as keyof typeof MAP_THEME_OPTIONS;
    if (!MAP_THEME_OPTIONS[provider]?.some(option => option.value === raw)) invalid();
  }
  if (key === 'wm-analysis-frameworks') {
    const frameworks: unknown = JSON.parse(raw);
    if (!Array.isArray(frameworks) || frameworks.length > MAX_IMPORTED) invalid();
    if (!Array.isArray(frameworks)) return;
    for (const fw of frameworks) {
      if (!isRecord(fw) || typeof fw.id !== 'string' || typeof fw.name !== 'string'
        || typeof fw.description !== 'string' || typeof fw.systemPromptAppend !== 'string'
        || fw.systemPromptAppend.length > MAX_INSTRUCTIONS_LEN || fw.isBuiltIn !== false
        || typeof fw.createdAt !== 'number' || !Number.isFinite(fw.createdAt)) invalid();
    }
  }
  if (key === 'wm-panel-frameworks') {
    const selections: unknown = JSON.parse(raw);
    if (!isRecord(selections) || !Object.values(selections).every(value => value === null || typeof value === 'string')) invalid();
  }
  if (key === 'worldmonitor-live-channels') {
    const channels: unknown = JSON.parse(raw);
    if (!isRecord(channels) || !Array.isArray(channels.order) || !channels.order.every(id => typeof id === 'string')
      || !Array.isArray(channels.custom)) invalid();
    if (!isRecord(channels) || !Array.isArray(channels.custom)) return;
    for (const channel of channels.custom) {
      if (!isRecord(channel) || typeof channel.id !== 'string' || typeof channel.name !== 'string') invalid();
      if (channel.handle !== undefined && typeof channel.handle !== 'string') invalid();
      if (channel.hlsUrl !== undefined) {
        if (typeof channel.hlsUrl !== 'string' || channel.hlsUrl.length > 2048) invalid();
        const url = new URL(channel.hlsUrl);
        if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) invalid();
      }
    }
  }
  if (DISABLED_FEEDS_KEY_RE.test(key) && !isStringList(JSON.parse(raw))) invalid();
}

function normalizeStoredJson(raw: string, normalize: (parsed: unknown) => unknown): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const state = normalize(parsed);
  return state === null ? null : JSON.stringify(state);
}

async function parseImportedEntries(parsed: unknown): Promise<Array<[string, string]>> {
  if (!isRecord(parsed) || !isRecord(parsed.data)) {
    throw new Error('Invalid format: expected an object with a data property.');
  }
  if (parsed.version !== 1) {
    throw new Error(`Unsupported settings version: ${parsed.version}`);
  }

  const [frameworks, maps, streams, tabStore] = await Promise.all([
    import('@/services/analysis-framework-store'), import('@/config/basemap'), import('@/services/ai-flow-settings'),
    import('@/services/tab-store'),
  ]);
  const policies = { ...frameworks, ...maps, ...streams };
  // A Record so a new tab-store key family cannot be admitted without a parser.
  const tabStoreNormalizers: Record<TabStoreKeyFamily, (parsed: unknown) => unknown> = {
    'worldmonitor-tabs-v1': tabStore.normalizeTabsState,
    'worldmonitor-new-tab-panels-v1': tabStore.normalizeNewTabPanels,
  };
  const entries: Array<[string, string]> = [];
  let decodedBytes = 0;
  const encoder = new TextEncoder();
  for (const [key, value] of Object.entries(parsed.data)) {
    if (!isSettingsKey(key)) continue;
    // Without the source list it belongs to, the marker would stop this browser
    // from ever switching on the sources of the restored language.
    if (LOCALE_BOOST_KEY_RE.test(key) && !('worldmonitor-disabled-feeds' in parsed.data)) continue;
    // Pinned webcams accept any input shape here and are re-serialized through
    // the shared normalizer, matching the browser-store write path; every
    // other setting must already be a stored string.
    const stored = key === PINNED_WEBCAMS_KEY ? normalizePinnedWebcamsPreference(value) : value;
    if (typeof stored !== 'string') {
      throw new Error(`Invalid setting: ${key} must be a string.`);
    }
    const size = encoder.encode(stored).length;
    decodedBytes += size + key.length;
    if (size > 256 * 1024 || decodedBytes > 1024 * 1024) throw new Error('Settings payload is too large.');
    // Tab-store values are admitted under the same shape rules the app reads
    // storage with. Unusable ones are skipped, not fatal: the rest of the
    // backup (panels, layers, monitors, ...) is still worth restoring alone.
    const family = tabStoreKeyFamily(key);
    if (family !== null) {
      const normalized = normalizeStoredJson(stored, tabStoreNormalizers[family]);
      if (normalized !== null) entries.push([key, normalized]);
      continue;
    }
    validateSetting(key, stored, policies);
    // The monitor reader trusts the stored JSON and immediately uses array
    // and string methods. Reject invalid records before changing any settings.
    if (key === 'worldmonitor-monitors' && !isMonitorList(JSON.parse(stored))) {
      throw new Error('Invalid setting: worldmonitor-monitors must contain monitor records.');
    }
    entries.push([key, stored]);
  }
  return entries;
}

export const __testing__ = { isSettingsKey };

export function exportSettings(): void {
  const data: Record<string, string> = {};

  for (const flush of exportFlushHooks.keys()) flush();

  // Storage that cannot be read has no settings to export, and handing the
  // user a downloadable file anyway is worse than failing: the caller in
  // preferences-content.ts wraps this in try/catch and shows `exportSuccess`
  // when it returns, so a silent empty payload becomes a green "Exported"
  // toast over a backup containing nothing (#7833 review). Stay loud.
  //
  // Testing AVAILABILITY is not enough on its own, which an earlier round of
  // this fix got wrong: a handle can exist while enumeration or an individual
  // read throws, and the degrading accessors then return `[]`/`null` and
  // rebuild exactly that empty-but-successful backup. The snapshot reports
  // whether the reads themselves succeeded, so a partial one fails instead of
  // shipping a backup the user would only discover was empty when restoring.
  const snapshot = safeStorageSnapshot();
  if (!snapshot.ok) {
    throw new Error('Settings export could not read browser storage.');
  }

  let variant = 'full';
  for (const [key, value] of snapshot.entries) {
    if (key === 'worldmonitor-variant' && value) variant = value;
    // Import rejects the whole file over a damaged source list (#12725), so export only its names.
    if (DISABLED_FEEDS_KEY_RE.test(key)) {
      const names = normalizeStoredJson(value, usableSourceNames);
      if (names !== null) data[key] = names;
      continue;
    }
    if (isSettingsKey(key)) data[key] = key === PINNED_WEBCAMS_KEY ? normalizePinnedWebcamsPreference(value) : value;
  }

  const exportData: ExportedSettings = {
    version: 1,
    timestamp: new Date().toISOString(),
    variant,
    data,
  };

  const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  a.download = `worldmonitor-settings-${ts}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function importSettings(file: File): Promise<ImportResult> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_IMPORT_SIZE_BYTES) {
      reject(new Error('File is too large. Maximum size is 5MB.'));
      return;
    }

    const reader = new FileReader();

    reader.onload = async (e) => {
      try {
        const result = e.target?.result as string;
        const entries = await parseImportedEntries(JSON.parse(result));
        const { applyLocalPreferenceImport } = await import('./cloud-prefs-sync');
        const { invalidateFrameworkCache } = await import('@/services/analysis-framework-store');

        applyLocalPreferenceImport(entries);
        const importedKeys = entries.map(([key]) => key);
        // Imported layouts take effect on reload. Their previous live owners
        // must not replace them if the user exports before reloading.
        for (const [flush, persistedKeys] of exportFlushHooks) {
          if (importedKeys.some(key => persistedKeys.has(key))) exportFlushHooks.delete(flush);
        }
        // The imported panels are the imported active tab's.
        if (importedKeys.includes('worldmonitor-panels')) safeStorageRemove(LIVE_LAYOUT_TAB_KEY);
        invalidatePanelStorageCacheForKeys(importedKeys);
        // An open World Clock keeps its cities in memory and would save them over the
        // imported ones. It re-reads them on a storage event, which the browser does
        // not send to the window that wrote the value.
        const clock = entries.find(([key]) => key === WORLD_CLOCK_KEY);
        if (clock) window.dispatchEvent(new StorageEvent('storage', { key: clock[0], newValue: clock[1] }));
        // `?lang=` outranks the stored choice, so a leftover one would undo the
        // imported language on reload. changeLanguage() drops it the same way.
        if (importedKeys.includes(EXPLICIT_LOCALE_KEY)) {
          try {
            const stripped = stripQueryLanguage(window.location.href);
            if (stripped !== window.location.href) window.history.replaceState(window.history.state, '', stripped);
          } catch { /* history unavailable */ }
        }
        invalidateFrameworkCache();
        const keysImported = entries.length;

        resolve({ success: true, keysImported });
      } catch (err) {
        reject(err);
      }
    };

    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}
