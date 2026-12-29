/**
 * Saves that either failed without telling the visitor, or wrote back a list
 * loaded before another window changed it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/utils/user-location', () => ({ resolveUserCountryCode: async () => null }));

import { PanelLayoutManager } from '@/app/panel-layout';
import { STORAGE_KEYS } from '@/config';
import { initLiveChannelsWindow } from '@/live-channels-window';
import { loadFrameworkLibrary, saveImportedFramework } from '@/services/analysis-framework-store';
import type { McpPanelSpec } from '@/services/mcp-store';
import { suppressTrendingTerm } from '@/services/trending-keywords';
import { saveWidget, type CustomWidgetSpec } from '@/services/widget-store';

const NOT_SAVED = "Couldn't save. This browser is blocking site storage.";
const framework = { id: 'f1', name: 'Mine', description: '', systemPromptAppend: 'Think twice.' };

beforeAll(() => initTestI18n());
/** Own the store: happy-dom's localStorage does not route through Storage.prototype. */
class MemoryStorage {
  private readonly store = new Map<string, string>();
  refuseWrites = false;
  getItem(key: string): string | null { return this.store.get(key) ?? null; }
  setItem(key: string, value: string): void {
    if (this.refuseWrites) throw new DOMException('blocked', 'SecurityError');
    this.store.set(key, String(value));
  }
  removeItem(key: string): void { this.store.delete(key); }
}
let storage: MemoryStorage;
const read = <T,>(key: string): T => JSON.parse(storage.getItem(key)!) as T;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('a save the browser refuses', () => {
  it('fails for a basic widget, as it already did for a Pro one', async () => {
    storage.refuseWrites = true;
    const spec = { id: 'w1', title: 'W', html: '<p>x</p>', tier: 'basic', conversationHistory: [] } as unknown as CustomWidgetSpec;
    await expect(saveWidget(spec)).rejects.toThrow();
    await expect(saveWidget({ ...spec, tier: 'pro' })).rejects.toThrow();
  });

  it('fails for an imported framework, so the import form can say so', () => {
    storage.refuseWrites = true;
    expect(() => saveImportedFramework(framework)).toThrow(NOT_SAVED);
  });

  it('is reported for a connected data panel', async () => {
    const layout = Object.assign(Object.create(PanelLayoutManager.prototype), {
      ctx: { isDestroyed: false, panelSettings: {} },
      importPanel: async () => null,
    }) as { addMcpPanel(spec: McpPanelSpec): void };
    storage.refuseWrites = true;
    layout.addMcpPanel({ id: 'mcp-1', title: 'Data', refreshIntervalMs: 60_000 } as McpPanelSpec);
    expect(document.querySelector('.toast-notification')?.textContent).toBe(NOT_SAVED);
  });
});

it('an imported framework with a pasted article for a name keeps a usable name', () => {
  saveImportedFramework({ ...framework, name: 'long '.repeat(5000) });
  const saved = loadFrameworkLibrary().find((f) => f.id === 'f1')!;
  expect(saved.name.length).toBeLessThanOrEqual(100);
});

describe('two windows', () => {
  it('a trending term muted in the other window stays muted', () => {
    const key = 'worldmonitor-trending-config-v1';
    suppressTrendingTerm('alpha');
    const other = read<{ blockedTerms: string[] }>(key);
    storage.setItem(key, JSON.stringify({ ...other, blockedTerms: [...other.blockedTerms, 'bravo'] }));

    expect(suppressTrendingTerm('charlie').blockedTerms).toEqual(expect.arrayContaining(['alpha', 'bravo', 'charlie']));
  });

  it('a live channel added in the other window survives a change here', async () => {
    const mine = { id: 'custom-hls-1', name: 'Local TV', hlsUrl: 'https://tv.example/live.m3u8' };
    const write = (order: string[]): string => {
      const value = JSON.stringify({ order, custom: [mine], displayNameOverrides: {} });
      storage.setItem(STORAGE_KEYS.liveChannels, value);
      return value;
    };
    write(['custom-hls-1']);
    const container = document.createElement('div');
    document.body.append(container);
    await initLiveChannelsWindow(container);

    const newValue = write(['custom-hls-1', 'bloomberg']);
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.liveChannels, newValue }));
    document.querySelector<HTMLElement>('[data-channel-id="custom-hls-1"] .live-news-manage-row-name')!.click();
    const row = document.querySelector<HTMLElement>('.live-news-manage-row-editing')!;
    row.querySelector<HTMLInputElement>('.live-news-manage-edit-name')!.value = 'Town TV';
    row.querySelector<HTMLButtonElement>('.live-news-manage-save')!.click();

    const saved = read<{ order: string[]; custom: { name: string }[] }>(STORAGE_KEYS.liveChannels);
    expect(saved.order).toEqual(['custom-hls-1', 'bloomberg']);
    expect(saved.custom[0]!.name).toBe('Town TV');
  });
});
