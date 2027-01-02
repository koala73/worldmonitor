import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSettings, importSettings, registerSettingsExportFlush } from '@/utils/settings-persistence';
import { invalidatePanelStorageCacheForKeys, loadPanelCollapsed, loadPanelSpans, savePanelCollapsed } from '@/utils/panel-storage';
import { EXPLICIT_LOCALE_KEY } from '@/utils/i18n-url';
import { WorldClockPanel } from '@/components/WorldClockPanel';
import { SITE_VARIANTS } from '@/config/variant';
import { getAiFlowSettings, setAiFlowSetting } from '@/services/ai-flow-settings';
import { addTelegramWatchlistEntry, getTelegramWatchlistEntries } from '@/services/telegram-watchlist';
import { suppressTrendingTerm } from '@/services/trending-keywords';

const monitor = { id: 'saved', color: '#ff0000', keywords: ['oil', 'gas'] };
const file = (data: unknown, version = 1) => new File([JSON.stringify({ version, data })], 'settings.json');
const snapshot = () => Object.fromEntries(Object.keys(localStorage).map(key => [key, localStorage.getItem(key)]));

beforeEach(() => {
  localStorage.clear();
  invalidatePanelStorageCacheForKeys(['worldmonitor-panel-spans']);
  localStorage.setItem('worldmonitor-monitors', JSON.stringify([monitor]));
  localStorage.setItem('worldmonitor-theme', 'dark');
  localStorage.setItem('unrelated', 'keep');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('settings file import', () => {
  it.each([
    '{}', '[null]', 'not JSON',
    JSON.stringify([{ ...monitor, keywords: [3] }]),
    JSON.stringify([{ ...monitor, keywords: 'oil' }]),
    JSON.stringify([{ ...monitor, id: 3 }]),
    JSON.stringify([{ ...monitor, color: null }]),
    JSON.stringify([{ ...monitor, name: 1 }]),
    JSON.stringify([{ ...monitor, lat: '25' }]),
    JSON.stringify([{ ...monitor, lon: null }]),
  ])('rejects malformed monitor value %s without changing any storage', async value => {
    const before = snapshot();
    await expect(importSettings(file({ 'worldmonitor-theme': 'light', 'worldmonitor-monitors': value }))).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  it.each([null, [], 'settings'])('rejects invalid data envelope %j', async data => {
    const before = snapshot();
    await expect(importSettings(file(data))).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  it.each([null, {}])('rejects a recognized non-string value %j before writing', async value => {
    const before = snapshot();
    await expect(importSettings(file({ 'worldmonitor-theme': 'light', 'wm-font-scale': value }))).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  it('round trips real exports including legacy optional fields and variant prefixes', async () => {
    localStorage.setItem('worldmonitor-monitors', JSON.stringify([monitor, { ...monitor, id: 'geo', name: 'Energy', lat: 25, lon: 55, futureField: true }]));
    localStorage.setItem('worldmonitor-panels-tech', '{"future-panel":{"enabled":true}}');
    localStorage.setItem('wm-map-theme:carto', 'voyager');
    localStorage.setItem('worldmonitor-disabled-feeds-schema', '9');
    const before = snapshot();
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:settings');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    exportSettings();
    const blob = create.mock.calls[0]![0] as Blob;
    const exported = JSON.parse(await blob.text());
    expect(exported.version).toBe(1);
    expect(exported.data.unrelated).toBeUndefined();
    localStorage.clear();
    await expect(importSettings(new File([await blob.text()], 'export.json'))).resolves.toEqual({ success: true, keysImported: Object.keys(exported.data).length });
    expect(snapshot()).toEqual(Object.fromEntries(Object.entries(before).filter(([key]) => key !== 'unrelated')));
  });

  it('accepts an empty monitor list, ignores unrelated values and invalidates panel cache', async () => {
    localStorage.setItem('worldmonitor-panel-spans', '{"news":2}');
    expect(loadPanelSpans()).toEqual({ news: 2 });
    await expect(importSettings(file({ 'worldmonitor-monitors': '[]', 'worldmonitor-panel-spans': '{"news":3}', unrelated: {} }))).resolves.toEqual({ success: true, keysImported: 2 });
    expect(localStorage.getItem('worldmonitor-monitors')).toBe('[]');
    expect(localStorage.getItem('unrelated')).toBe('keep');
    expect(loadPanelSpans()).toEqual({ news: 3 });
  });

  it('rejects unsupported versions, oversized files and malformed JSON without writes', async () => {
    const before = snapshot();
    for (const input of [file({ 'worldmonitor-theme': 'light' }, 2), new File(['{'], 'broken.json'), new File([' '.repeat(5 * 1024 * 1024 + 1)], 'large.json')]) {
      await expect(importSettings(input)).rejects.toThrow();
      expect(snapshot()).toEqual(before);
    }
  });

  it('does not turn a storage failure into import success', async () => {
    const storage = localStorage;
    vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage), removeItem: storage.removeItem.bind(storage), setItem() { throw new DOMException('Full', 'QuotaExceededError'); } });
    await expect(importSettings(file({ 'worldmonitor-theme': 'light' }))).rejects.toThrow('Cannot persist');
  });
});


it('ignores prefix impostors while preserving known variant keys', async () => {
  await importSettings(file({ 'worldmonitor-theme-evil': '=bad', 'worldmonitor-panels-tech': '{}', 'wm-map-theme:unknown': 'bad' }));
  expect(localStorage.getItem('worldmonitor-theme-evil')).toBeNull();
  expect(localStorage.getItem('wm-map-theme:unknown')).toBeNull();
  expect(localStorage.getItem('worldmonitor-panels-tech')).toBe('{}');
});

it.each([
  ['worldmonitor-theme', 'invalid'],
  ['wm-stream-quality', 'ultra'],
  ['wm-map-theme:carto', 'invalid'],
  ['wm-analysis-frameworks', JSON.stringify([{ id: 'x', name: 'x', description: '', systemPromptAppend: 'x'.repeat(2001), isBuiltIn: false, createdAt: 0 }])],
  ['worldmonitor-live-channels', JSON.stringify({ order: ['x'], custom: [{ id: 'x', name: 'x', hlsUrl: 'javascript:alert(1)' }] })],
  ['worldmonitor-monitors', ' '.repeat(256 * 1024 + 1)],
])('rejects invalid %s before any storage change', async (key, value) => {
  const before = snapshot();
  await expect(importSettings(file({ 'worldmonitor-theme': 'light', [key]: value }))).rejects.toThrow();
  vi.unstubAllGlobals();
  expect(snapshot()).toEqual(before);
});

describe('disabled feeds import (#12725)', () => {
  it.each(['{}', '5', 'true', '[1]', 'not JSON'])(
    'rejects malformed worldmonitor-disabled-feeds value %s without changing any storage',
    async value => {
      const before = snapshot();
      await expect(importSettings(file({
        'worldmonitor-theme': 'light',
        'worldmonitor-disabled-feeds': value,
      }))).rejects.toThrow();
      expect(snapshot()).toEqual(before);
    },
  );

  it.each(['{}', '5', 'true', '[1]', 'not JSON'])(
    'rejects malformed worldmonitor-disabled-feeds-tech value %s without changing any storage',
    async value => {
      const before = snapshot();
      await expect(importSettings(file({
        'worldmonitor-theme': 'light',
        'worldmonitor-disabled-feeds-tech': value,
      }))).rejects.toThrow();
      expect(snapshot()).toEqual(before);
    },
  );

  it.each(['[]', '["Reuters"]'])('imports a valid disabled-feeds array %s', async value => {
    await expect(importSettings(file({
      'worldmonitor-disabled-feeds': value,
      'worldmonitor-disabled-feeds-tech': value,
    }))).resolves.toEqual({ success: true, keysImported: 2 });
    expect(localStorage.getItem('worldmonitor-disabled-feeds')).toBe(value);
    expect(localStorage.getItem('worldmonitor-disabled-feeds-tech')).toBe(value);
  });

  it.each([
    ['{}', undefined], ['[1]', undefined], ['not JSON', undefined], ['["BBC World",1]', '["BBC World"]'],
  ])('exports a file that can be imported when the stored list is %s', async (value, exported) => {
    localStorage.setItem('worldmonitor-disabled-feeds', value);
    localStorage.setItem('worldmonitor-disabled-feeds-tech', '["Reuters"]');
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:settings');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    exportSettings();
    const text = await (create.mock.calls[0]![0] as Blob).text();
    const { data } = JSON.parse(text) as { data: Record<string, string> };
    expect(data['worldmonitor-disabled-feeds']).toBe(exported);
    expect(data['worldmonitor-disabled-feeds-tech']).toBe('["Reuters"]');
    await expect(importSettings(new File([text], 'export.json'))).resolves.toMatchObject({ success: true });
  });
});

it('restores earlier entries when a later quota write fails', async () => {
  const before = snapshot();
  const original = localStorage.setItem.bind(localStorage);
  let failed = false;
  const storage = localStorage;
  vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage), removeItem: storage.removeItem.bind(storage), setItem(key: string, value: string) {
    if (key === 'wm-font-scale' && !failed) { failed = true; throw new DOMException('Full', 'QuotaExceededError'); }
    return original(key, value);
  } });
  await expect(importSettings(file({ 'worldmonitor-theme': 'light', 'wm-font-scale': '1.2' }))).rejects.toThrow('Cannot persist');
  vi.unstubAllGlobals();
  expect(snapshot()).toEqual(before);
});

describe('dashboard tabs in the settings backup (#9372)', () => {
  const tab = (id: string, name: string) => ({ id, name, panelSettings: { news: { enabled: true } }, panelOrder: ['news'], bottomSet: [] });
  const tabsState = { activeTabId: 'tab-b-2', tabs: [tab('tab-a-1', 'Markets'), tab('tab-b-2', 'Food resilience')] };
  const exportToObject = async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:settings');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    exportSettings();
    return JSON.parse(await (create.mock.calls[0]![0] as Blob).text()) as { data: Record<string, string> };
  };

  it('exports every variant tabs key and ignores impostors', async () => {
    localStorage.setItem('worldmonitor-tabs-v1:full', JSON.stringify(tabsState));
    localStorage.setItem('worldmonitor-tabs-v1:tech', JSON.stringify(tabsState));
    localStorage.setItem('worldmonitor-tabs-v1:evil', '{}');
    localStorage.setItem('worldmonitor-tabs-v2:full', '{}');
    const { data } = await exportToObject();
    expect(data['worldmonitor-tabs-v1:full']).toBe(JSON.stringify(tabsState));
    expect(data['worldmonitor-tabs-v1:tech']).toBe(JSON.stringify(tabsState));
    expect(data['worldmonitor-tabs-v1:evil']).toBeUndefined();
    expect(data['worldmonitor-tabs-v2:full']).toBeUndefined();
  });

  it('exports saved new-tab panels per variant and ignores impostors', async () => {
    const saved = '[{"key":"live-news","on":false}]';
    localStorage.setItem('worldmonitor-new-tab-panels-v1:tech', saved);
    localStorage.setItem('worldmonitor-new-tab-panels-v1:evil', saved);
    localStorage.setItem('worldmonitor-new-tab-panels-v2:tech', saved);
    const { data } = await exportToObject();
    expect(data['worldmonitor-new-tab-panels-v1:tech']).toBe(saved);
    expect(data['worldmonitor-new-tab-panels-v1:evil']).toBeUndefined();
    expect(data['worldmonitor-new-tab-panels-v2:tech']).toBeUndefined();
  });

  it('imports saved new-tab panels through their parser', async () => {
    await expect(importSettings(file({
      'worldmonitor-new-tab-panels-v1:tech': '[{"key":"live-news","on":false,"proGated":true},{"key":"live-news","on":true}]',
      'worldmonitor-new-tab-panels-v1:evil': '[{"key":"live-news","on":false}]',
    }))).resolves.toEqual({ success: true, keysImported: 1 });
    expect(localStorage.getItem('worldmonitor-new-tab-panels-v1:tech')).toBe('[{"key":"live-news","on":false}]');
    expect(localStorage.getItem('worldmonitor-new-tab-panels-v1:evil')).toBeNull();
  });

  it('runs registered flush hooks before reading storage, until they unregister', async () => {
    localStorage.setItem('worldmonitor-tabs-v1:full', JSON.stringify({ ...tabsState, activeTabId: 'tab-a-1' }));
    const flush = vi.fn(() => localStorage.setItem('worldmonitor-tabs-v1:full', JSON.stringify(tabsState)));
    const unregister = registerSettingsExportFlush(flush, ['worldmonitor-tabs-v1:full']);
    expect((await exportToObject()).data['worldmonitor-tabs-v1:full']).toBe(JSON.stringify(tabsState));
    expect(flush).toHaveBeenCalledTimes(1);
    unregister();
    vi.restoreAllMocks();
    localStorage.setItem('worldmonitor-tabs-v1:full', '{"activeTabId":"tab-a-1","tabs":[]}');
    expect((await exportToObject()).data['worldmonitor-tabs-v1:full']).toBe('{"activeTabId":"tab-a-1","tabs":[]}');
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('round trips tab workspaces through export and import', async () => {
    localStorage.setItem('worldmonitor-tabs-v1:full', JSON.stringify(tabsState));
    const { data } = await exportToObject();
    localStorage.clear();
    await expect(importSettings(file(data))).resolves.toEqual({ success: true, keysImported: Object.keys(data).length });
    expect(localStorage.getItem('worldmonitor-tabs-v1:full')).toBe(JSON.stringify(tabsState));
  });

  it.each([
    'not JSON', 'null', '[]', '{"tabs":[]}', '{"tabs":{}}',
    JSON.stringify({ activeTabId: 'tab-a-1', tabs: [{ id: 'tab-a-1', name: 'x', panelSettings: null, panelOrder: [], bottomSet: [] }] }),
    JSON.stringify({ activeTabId: 'tab-a-1', tabs: [{ id: 'tab-a-1', name: 'x', panelSettings: {}, panelOrder: 'news', bottomSet: [] }] }),
  ])('skips unusable tab state %s without failing the rest of the import', async value => {
    await expect(importSettings(file({ 'worldmonitor-theme': 'light', 'worldmonitor-tabs-v1:full': value }))).resolves.toEqual({ success: true, keysImported: 1 });
    expect(localStorage.getItem('worldmonitor-theme')).toBe('light');
    expect(localStorage.getItem('worldmonitor-tabs-v1:full')).toBeNull();
  });

  it('drops malformed tabs and heals an unknown active id on import', async () => {
    const mixed = { activeTabId: 'tab-gone-9', tabs: [{ id: 'tab-a-1' }, tab('tab-b-2', 'Food resilience'), null] };
    await expect(importSettings(file({ 'worldmonitor-tabs-v1:full': JSON.stringify(mixed) }))).resolves.toEqual({ success: true, keysImported: 1 });
    expect(JSON.parse(localStorage.getItem('worldmonitor-tabs-v1:full')!)).toEqual({ activeTabId: 'tab-b-2', tabs: [tab('tab-b-2', 'Food resilience')] });
  });

  it('still rejects a non-string tabs value before writing anything', async () => {
    const before = snapshot();
    await expect(importSettings(file({ 'worldmonitor-theme': 'light', 'worldmonitor-tabs-v1:full': tabsState }))).rejects.toThrow('must be a string');
    expect(snapshot()).toEqual(before);
  });
});

describe('choices the settings backup used to leave out', () => {
  const exportData = async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:settings');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    exportSettings();
    return (JSON.parse(await (create.mock.calls[0]![0] as Blob).text()) as { data: Record<string, string> }).data;
  };

  it('restores the map flash and badge switches', async () => {
    setAiFlowSetting('mapNewsFlash', false);
    setAiFlowSetting('badgeAnimation', true);
    const data = await exportData();
    localStorage.clear();
    expect(getAiFlowSettings()).toMatchObject({ mapNewsFlash: true, badgeAnimation: false });
    await importSettings(file(data));
    expect(getAiFlowSettings()).toMatchObject({ mapNewsFlash: false, badgeAnimation: true });
  });

  it('restores collapsed panels and the alert popup switch', async () => {
    savePanelCollapsed('markets', true);
    localStorage.setItem('wm-alert-popup-enabled', '1');
    const data = await exportData();
    localStorage.clear();
    invalidatePanelStorageCacheForKeys(['worldmonitor-panel-collapsed']);
    expect(loadPanelCollapsed()).toEqual({});
    await importSettings(file(data));
    expect(loadPanelCollapsed()).toEqual({ markets: true });
    expect(localStorage.getItem('wm-alert-popup-enabled')).toBe('1');
  });

  it('restores the Telegram watchlist and dismissed trending terms', async () => {
    addTelegramWatchlistEntry({ username: 'worldnews', title: 'World News' });
    suppressTrendingTerm('budget');
    const data = await exportData();
    const trending = localStorage.getItem('worldmonitor-trending-config-v1');
    expect(trending).toContain('budget');
    localStorage.clear();
    await importSettings(file(data));
    expect(getTelegramWatchlistEntries()).toEqual([{ username: 'worldnews', title: 'World News' }]);
    expect(localStorage.getItem('worldmonitor-trending-config-v1')).toBe(trending);
  });

  it('restores the world clock cities in their order', async () => {
    const cities = '["tokyo","paris","new-york"]';
    localStorage.setItem('worldmonitor-world-clock-cities', cities);
    const data = await exportData();
    localStorage.clear();
    await importSettings(file(data));
    const panel = new WorldClockPanel();
    try {
      await vi.waitFor(() => expect(
        Array.from(panel.getElement().querySelectorAll<HTMLElement>('.wc-row'), row => row.dataset.cityId),
      ).toEqual(['tokyo', 'paris', 'new-york']));
    } finally {
      panel.destroy();
    }
  });

  it('keeps an open world clock from saving its old cities over the imported ones', async () => {
    const key = 'worldmonitor-world-clock-cities';
    const rows = (panel: WorldClockPanel) =>
      Array.from(panel.getElement().querySelectorAll<HTMLElement>('.wc-row'), row => row.dataset.cityId);
    localStorage.setItem(key, '["london","dubai"]');
    const panel = new WorldClockPanel();
    document.body.append(panel.getElement());
    try {
      await vi.waitFor(() => expect(rows(panel)).toEqual(['london', 'dubai']));
      await importSettings(file({ [key]: '["tokyo","paris"]' }));
      await vi.waitFor(() => expect(rows(panel)).toEqual(['tokyo', 'paris']));
      panel.getElement().querySelector<HTMLButtonElement>('.wc-settings-btn')!.click();
      let box: HTMLInputElement | null = null;
      await vi.waitFor(() => {
        box = panel.getElement().querySelector<HTMLInputElement>('input[data-city-id="singapore"]');
        expect(box).not.toBeNull();
      });
      box!.click();
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['tokyo', 'paris', 'singapore']);
    } finally {
      panel.destroy();
      panel.getElement().remove();
    }
  });

  it('restores news sort orders on every dashboard, the webcam markers and the mission', async () => {
    const saved = Object.fromEntries([
      ...SITE_VARIANTS.map(variant => [`wm_sort_${variant}_ai-news`, 'newest']),
      ['wm-webcam-marker-mode', 'emoji'],
      ['worldmonitor-mission-preset-v1', 'crisis-desk'],
    ]) as Record<string, string>;
    for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
    const data = await exportData();
    localStorage.clear();
    await importSettings(file(data));
    for (const [key, value] of Object.entries(saved)) expect(localStorage.getItem(key), key).toBe(value);
  });

  it('counts sort order keys towards the import size limit', async () => {
    const many = Object.fromEntries(Array.from({ length: 30_000 }, (_, n) => [`wm_sort_full_${String(n).padStart(40, '0')}`, 'newest']));
    await expect(importSettings(file(many))).rejects.toThrow('too large');
    expect(Object.keys(localStorage).filter(key => key.startsWith('wm_sort_'))).toEqual([]);
  });

  it('sends the world clock no event when the backup has no cities', async () => {
    const listener = vi.fn();
    window.addEventListener('storage', listener);
    try {
      await importSettings(file({ 'wm-badge-animation': 'true' }));
      expect(listener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('storage', listener);
    }
  });

  // tests/fresh-profile-source-seed.test.mts runs the App.ts side of this.
  it('restores the language together with its finished source boost', async () => {
    localStorage.setItem(EXPLICIT_LOCALE_KEY, 'fr');
    localStorage.setItem('worldmonitor-locale-boost-fr', 'done');
    localStorage.setItem('worldmonitor-disabled-feeds', '["Le Monde"]');
    const data = await exportData();
    localStorage.clear();
    await importSettings(file(data));
    expect(localStorage.getItem(EXPLICIT_LOCALE_KEY)).toBe('fr');
    expect(localStorage.getItem('worldmonitor-locale-boost-fr')).toBe('done');
  });

  it('leaves the source boost to run when the backup has no source list', async () => {
    await importSettings(file({ [EXPLICIT_LOCALE_KEY]: 'fr', 'worldmonitor-locale-boost-fr': 'done' }));
    expect(localStorage.getItem(EXPLICIT_LOCALE_KEY)).toBe('fr');
    expect(localStorage.getItem('worldmonitor-locale-boost-fr')).toBeNull();
  });

  it('drops a ?lang= that would outrank the imported language on reload', async () => {
    const original = window.location.href;
    window.history.replaceState({ overlay: 'settings' }, '', '/dashboard?lang=en&zoom=2.00#orbital=48.86,2.29');
    try {
      await importSettings(file({ 'wm-badge-animation': 'true' }));
      expect(window.location.search, 'a backup without a language').toBe('?lang=en&zoom=2.00');
      await importSettings(file({ [EXPLICIT_LOCALE_KEY]: 'fr' }));
      expect(window.location.search).toBe('?zoom=2.00');
      expect(window.location.hash).toBe('#orbital=48.86,2.29');
      expect(window.history.state).toEqual({ overlay: 'settings' });
    } finally {
      window.history.replaceState(null, '', original);
    }
  });

  it('keeps credentials, account data and key impostors out of the backup', async () => {
    const left = [
      'wm-mcp-panels', 'wm-custom-widgets', 'wm-pro-key', 'wm-widget-key', 'wm-anon-claim-token', 'wm-followed-countries-v1',
      'worldmonitor-map-layers-expanded',
      'wm-locale-explicit-old', 'wm_sort_other_politics', 'wm_sort_full_', `wm_sort_full_${'x'.repeat(65)}`, 'old-wm_sort_full_politics',
      'worldmonitor-locale-boost-', 'worldmonitor-locale-boost-abcd', 'worldmonitor-locale-boost-fr-old', 'worldmonitor-locale-boost-FR',
    ];
    for (const key of left) localStorage.setItem(key, 'x');
    const data = await exportData();
    for (const key of left) expect(data, key).not.toHaveProperty([key]);
  });
});
