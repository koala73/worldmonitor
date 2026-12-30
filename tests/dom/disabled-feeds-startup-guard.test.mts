// Returning profiles can already hold a corrupted disabled-feeds value from an
// earlier import. App construction must still succeed (#12725).

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services')>()),
  openStorageForBoot: vi.fn(async () => true),
}));

import { App } from '@/App';
import { STORAGE_KEYS } from '@/config';
import { computeDefaultDisabledSources } from '@/config/feeds';

function seedReturningDisabledFeeds(value: string): void {
  // A returning profile has already taken the one-time source migrations.
  // The constructor still reads the stored list to build disabledSources.
  for (const key of [
    'worldmonitor-sources-reduction-v3',
    'worldmonitor-frontline-europe-enable-v1',
    'worldmonitor-strategic-defaults-enable-v1',
    'worldmonitor-regional-feed-rollout-reconcile-v1',
    'worldmonitor-canada-arctic-optin-v1',
    'worldmonitor-canada-depth-optin-v1',
    'worldmonitor-crisis-desk-optin-v1',
    'worldmonitor-curated-regional-optin-v1',
    'worldmonitor-german-rss-sources-v1',
    'worldmonitor-country-coverage-optin-v1',
    'worldmonitor-brazil-optin-v1',
    'worldmonitor-publisher-direct-optin-v1',
  ]) {
    localStorage.setItem(key, 'done');
  }
  localStorage.setItem(STORAGE_KEYS.disabledFeeds, value);
}

function makeApp(): App {
  const container = document.createElement('div');
  container.id = 'app';
  document.body.appendChild(container);
  return new App('app');
}

describe('disabled feeds startup guard (#12725)', () => {
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it.each(['{}', '5', 'true', '[1]'])(
    'starts with the default sources and repairs storage when the stored value is %s',
    value => {
      seedReturningDisabledFeeds(value);
      const app = makeApp();
      const disabled = (app as unknown as { state: { disabledSources: Set<string> } }).state.disabledSources;
      const defaults = computeDefaultDisabledSources('en').sort();
      expect([...disabled].sort()).toEqual(defaults);
      expect((JSON.parse(localStorage.getItem(STORAGE_KEYS.disabledFeeds)!) as string[]).sort()).toEqual(defaults);
      app.destroy();
    },
  );

  it.each(['{}', '[1]'])('repairs the list when cloud sync delivers %s to an open dashboard', value => {
    seedReturningDisabledFeeds(JSON.stringify(['Reuters']));
    const app = makeApp();
    const live = app as unknown as {
      state: { disabledSources: Set<string> };
      applyCloudSyncedPrefsToRuntime(keys: readonly string[]): void;
    };
    localStorage.setItem(STORAGE_KEYS.disabledFeeds, value);
    live.applyCloudSyncedPrefsToRuntime([STORAGE_KEYS.disabledFeeds]);
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.disabledFeeds)!) as string[];
    for (const name of computeDefaultDisabledSources('en')) {
      expect(live.state.disabledSources.has(name), name).toBe(true);
      expect(stored, name).toContain(name);
    }
    app.destroy();
  });

  it('keeps the defaults and a pending edit through a plan check when the repaired list cannot be saved', () => {
    seedReturningDisabledFeeds(JSON.stringify(['Reuters']));
    const app = makeApp();
    const live = app as unknown as {
      state: { disabledSources: Set<string>; pendingSourcePreferences?: { edits: Map<string, boolean> } };
      applyCloudSyncedPrefsToRuntime(keys: readonly string[]): void;
      reconcileSourceLimitForTier(pro: boolean): boolean;
    };
    localStorage.setItem(STORAGE_KEYS.disabledFeeds, '{}');
    const storage = localStorage;
    vi.stubGlobal('localStorage', {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem(key: string, value: string) {
        if (key === STORAGE_KEYS.disabledFeeds) throw new DOMException('Full', 'QuotaExceededError');
        storage.setItem(key, value);
      },
    });
    try {
      live.applyCloudSyncedPrefsToRuntime([STORAGE_KEYS.disabledFeeds]);
      live.reconcileSourceLimitForTier(true);
      expect(localStorage.getItem(STORAGE_KEYS.disabledFeeds)).toBe('{}');
      const defaults = computeDefaultDisabledSources('en').sort();
      expect([...live.state.disabledSources].sort()).toEqual(defaults);

      // The edit matches a default, so only the stored value shows that it is still unsaved.
      const edits = new Map([[defaults[0]!, true]]);
      live.state.pendingSourcePreferences = {
        ...live.state.pendingSourcePreferences, gateOwned: null, migrationMarkers: [], edits,
      } as typeof live.state.pendingSourcePreferences;
      live.reconcileSourceLimitForTier(true);
      expect(live.state.pendingSourcePreferences?.edits).toEqual(edits);

      vi.unstubAllGlobals();
      live.reconcileSourceLimitForTier(true);
      expect(live.state.pendingSourcePreferences).toBeUndefined();
      expect((JSON.parse(localStorage.getItem(STORAGE_KEYS.disabledFeeds)!) as string[]).sort()).toEqual(defaults);
    } finally {
      vi.unstubAllGlobals();
      app.destroy();
    }
  });

  it('takes the sources and monitors another window saved', () => {
    seedReturningDisabledFeeds(JSON.stringify(['Reuters']));
    const app = makeApp();
    const live = app as unknown as {
      state: { disabledSources: Set<string>; monitors: { id: string }[] };
      enforceFreeTierLimits(): void;
      dataLoader: { updateMonitorResults(): void };
      handleSharedPreferenceStorage?(event: { key: string; newValue: string | null }): void;
    };
    live.enforceFreeTierLimits = () => {};
    live.dataLoader.updateMonitorResults = () => {};
    const other = (key: string, value: unknown) => {
      localStorage.setItem(key, JSON.stringify(value));
      live.handleSharedPreferenceStorage?.({ key, newValue: JSON.stringify(value) });
    };
    other(STORAGE_KEYS.disabledFeeds, ['Reuters', 'Africa News']);
    expect(live.state.disabledSources.has('Africa News')).toBe(true);
    other(STORAGE_KEYS.monitors, [{ id: 'hormuz', keywords: ['hormuz'], color: '#f00' }]);
    expect(live.state.monitors.map((monitor) => monitor.id)).toEqual(['hormuz']);
    app.destroy();
  });

  it('keeps every source on when cloud sync delivers an empty list', () => {
    seedReturningDisabledFeeds(JSON.stringify(['Reuters']));
    const app = makeApp();
    const live = app as unknown as {
      state: { disabledSources: Set<string> };
      enforceFreeTierLimits(): void;
      applyCloudSyncedPrefsToRuntime(keys: readonly string[]): void;
    };
    // The free source cap would turn sources off again.
    live.enforceFreeTierLimits = () => {};
    localStorage.setItem(STORAGE_KEYS.disabledFeeds, '[]');
    live.applyCloudSyncedPrefsToRuntime([STORAGE_KEYS.disabledFeeds]);
    expect([...live.state.disabledSources]).toEqual([]);
    expect(localStorage.getItem(STORAGE_KEYS.disabledFeeds)).toBe('[]');
    app.destroy();
  });

  it('keeps a valid stored source list', () => {
    seedReturningDisabledFeeds(JSON.stringify(['Reuters']));
    const app = makeApp();
    const disabled = (app as unknown as { state: { disabledSources: Set<string> } }).state.disabledSources;
    expect([...disabled]).toEqual(['Reuters']);
    app.destroy();
  });
});
